import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createNetgear, mbToBytes, parseSoap, soapEnvelope } from '../netgear.ts';
import { cfg, serve, testContext, type TestServer } from './helpers.ts';

const MB = 1024 * 1024;

function reply(res: ServerResponse, method: string, code: string, fields: Record<string, string> = {}, cookie?: string) {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
<SOAP-ENV:Body>
<m:${method}Response xmlns:m="urn:NETGEAR-ROUTER:service:DeviceConfig:1">
${Object.entries(fields).map(([k, v]) => `<${k}>${v}</${k}>`).join('\n')}
</m:${method}Response>
<ResponseCode>${code}</ResponseCode>
</SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;
  res.writeHead(200, { 'content-type': 'text/xml', ...(cookie ? { 'set-cookie': [`${cookie}; Path=/; HttpOnly`] } : {}) });
  res.end(body);
}

describe('Netgear SOAP pieces', () => {
  it('builds an envelope with escaped parameters', () => {
    const x = soapEnvelope('DeviceConfig', 'SOAPLogin', { Username: 'admin', Password: 'a<b&c' });
    expect(x).toContain('<M1:SOAPLogin xmlns:M1="urn:NETGEAR-ROUTER:service:DeviceConfig:1">');
    expect(x).toContain('<Password>a&lt;b&amp;c</Password>');
    expect(x).toContain('<SessionID>A7D88AE69687E58D9A00</SessionID>');
  });

  it('reads fields and the response code', () => {
    const { code, fields } = parseSoap('<x><NewTodayUpload>12.5</NewTodayUpload><ResponseCode>000</ResponseCode></x>');
    expect(code).toBe('000');
    expect(fields.NewTodayUpload).toBe('12.5');
  });

  it('converts MB counters, including "total/average" pairs', () => {
    expect(mbToBytes('1.5')).toBe(1.5 * MB);
    expect(mbToBytes('300.25/42.9')).toBe(Math.round(300.25 * MB));
    expect(mbToBytes('2,263')).toBe(2263 * MB); // BE-series firmware groups thousands
    expect(mbToBytes('3,356/559.47')).toBe(3356 * MB);
    expect(mbToBytes('')).toBeNull();
    expect(mbToBytes('n/a')).toBeNull();
  });
});

describe('netgear collector', () => {
  let srv: TestServer | null = null;
  afterEach(async () => {
    await srv?.close();
    srv = null;
  });

  /** A router that wants a login cookie, and whose counters grow by 1.25 MB down / 0.25 MB up per poll. */
  async function router(opts: { password?: string; expireAfter?: number; systemInfo?: boolean; meterOff?: boolean } = {}) {
    let down = 1000;
    let up = 100;
    let polls = 0;
    let session = '';
    srv = await serve((req, res, body) => {
      const action = String(req.headers.soapaction ?? '');
      const method = action.split('#')[1];
      if (method === 'SOAPLogin') {
        if (!body.includes(`<Password>${opts.password ?? 'pw'}</Password>`)) return reply(res, method, '401');
        session = `sess${Math.random()}`;
        return reply(res, method, '000', {}, `jwt_local=${session}`);
      }
      if (req.headers.cookie !== `jwt_local=${session}`) return reply(res, method, '401');
      if (method === 'GetTrafficMeterStatistics') {
        polls++;
        if (opts.expireAfter && polls === opts.expireAfter) session = 'expired';
        if (opts.meterOff) return reply(res, method, '000', { NewTodayConnectionTime: '0' });
        down += 1.25;
        up += 0.25;
        return reply(res, method, '000', { NewTodayDownload: down.toFixed(2), NewTodayUpload: up.toFixed(2), NewMonthDownload: '9000.5/300.1' });
      }
      if (method === 'GetSystemInfo') {
        return opts.systemInfo ? reply(res, method, '000', { NewCPUUtilization: '7', NewMemoryUtilization: '41' }) : reply(res, method, '501');
      }
      reply(res, method, '501');
    });
    return srv;
  }

  const make = (url: string, extra: Record<string, unknown> = {}) => {
    const ctx = testContext();
    return { ctx, c: createNetgear(cfg('netgear', { url, password: 'pw', device: 'gw', mirror: ['isp-box/wan0'], ...extra }), ctx) };
  };

  it('logs in once, keeps the session cookie, and turns MB counters into WAN rates', async () => {
    const s = await router({ systemInfo: true });
    const { c, ctx } = make(s.url);
    await c.poll(0);
    await c.poll(10_000);
    const logins = s.requests.filter((r) => String(r.headers.soapaction).endsWith('#SOAPLogin'));
    expect(logins).toHaveLength(1);
    expect(s.requests.every((r) => r.headers['content-type'] === 'multipart/form-data')).toBe(true);
    const wan = ctx.facts.ifaces.get('gw/wan0')!;
    expect(wan.inBps).toBeCloseTo((1.25 * MB * 8) / 10, -3); // ~1 Mb/s down
    expect(wan.outBps).toBeCloseTo((0.25 * MB * 8) / 10, -3);
    expect(ctx.facts.ifaces.get('isp-box/wan0')?.inBps).toBe(wan.inBps);
    expect(ctx.facts.hosts.get('gw')).toMatchObject({ cpuPct: 7, memPct: 41 });
  });

  it('logs in again when the router drops the session', async () => {
    const s = await router({ expireAfter: 1 });
    const { c, ctx } = make(s.url);
    await c.poll(0);
    await c.poll(10_000);
    expect(s.requests.filter((r) => String(r.headers.soapaction).endsWith('#SOAPLogin'))).toHaveLength(2);
    expect(ctx.facts.ifaces.get('gw/wan0')?.inBps).toBeGreaterThan(0);
    expect(ctx.facts.hosts.has('gw')).toBe(false); // firmware without GetSystemInfo: skipped quietly
  });

  it('explains a wrong password and a switched-off traffic meter, without echoing the password', async () => {
    const s = await router({ password: 'right' });
    const { c } = make(s.url, { password: 'wrong-secret' });
    await expect(c.poll(0)).rejects.toThrow(/login as "admin" refused/);
    await expect(c.poll(0)).rejects.not.toThrow(/wrong-secret/);
    await srv!.close();
    srv = null;
    const s2 = await router({ meterOff: true });
    await expect(make(s2.url).c.poll(0)).rejects.toThrow(/Traffic Meter/);
  });

  it('requires url, password and device', () => {
    expect(() => createNetgear(cfg('netgear', { password: 'p', device: 'gw' }), testContext())).toThrow(/"url" is required/);
    expect(() => createNetgear(cfg('netgear', { url: 'https://r', device: 'gw' }), testContext())).toThrow(/"password" is required/);
    expect(() => createNetgear(cfg('netgear', { url: 'https://r', password: 'p' }), testContext())).toThrow(/"device" is required/);
  });
});
