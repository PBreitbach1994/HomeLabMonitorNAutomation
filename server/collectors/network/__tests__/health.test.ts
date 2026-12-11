import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHealth, probe } from '../health.ts';
import { cfg, json, serve, testContext, type TestServer } from './helpers.ts';

describe('health probe', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((c) => c()));
  });

  async function http(status: number): Promise<TestServer> {
    const s = await serve((_req, res) => json(res, status, {}));
    closers.push(() => s.close());
    return s;
  }

  it('counts any HTTP answer below 500 as up', async () => {
    expect(await probe(`${(await http(200)).url}/identity`, 1000, true)).toMatchObject({ up: true, status: 200 });
    expect(await probe((await http(401)).url, 1000, true)).toMatchObject({ up: true, status: 401 });
    expect(await probe((await http(503)).url, 1000, true)).toMatchObject({ up: false, status: 503 });
    expect(await probe('http://127.0.0.1:1/', 500, true)).toEqual({ up: false });
  });

  it('checks plain TCP ports', async () => {
    const srv: Server = createServer((sock) => sock.end());
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise((r) => srv.close(() => r())));
    const port = (srv.address() as AddressInfo).port;
    expect((await probe(`tcp://127.0.0.1:${port}`, 1000, true)).up).toBe(true);
    expect((await probe('tcp://127.0.0.1:1', 500, true)).up).toBe(false);
    await expect(probe('tcp://127.0.0.1', 500, true)).rejects.toThrow(/host and port/);
    await expect(probe('ftp://x', 500, true)).rejects.toThrow(/only http/);
  });

  it('checks every service with a URL, keyed by service id', async () => {
    const ctx = testContext();
    ctx.lab.services = [
      { id: 'plex', label: 'Plex', host: 'srv', url: 'http://plex/identity' },
      { id: 'share', label: 'Share', host: 'nas', url: 'tcp://nas:445' },
      { id: 'bad', label: 'Bad', host: 'nas', url: 'gopher://x' },
      { id: 'none', label: 'No URL', host: 'nas' },
    ];
    const c = createHealth(cfg('health'), ctx, async (url) => {
      if (url.startsWith('gopher')) throw new Error('only http(s):// and tcp:// are checked');
      return { up: url.includes('plex') };
    });
    await c.poll(7);
    expect(Object.fromEntries(ctx.facts.http)).toEqual({ plex: { up: true, at: 7 }, share: { up: false, at: 7 } });
    expect(ctx.logs.some((l) => l.includes('bad: only http'))).toBe(true);
  });
});
