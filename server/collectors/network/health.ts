// Health-check collector: probes every service tile that has a health URL (NetBox custom field
// `dashboard_health_url`, or `url:` on a YAML service) → facts.http, keyed by service id.
//
//   http(s)://…  up when the server answers with any status below 500 (a 401 still means it's running)
//   tcp://host:port  up when the port accepts a connection (SMB shares, databases, anything without HTTP)
//
// The list is re-read every poll, so services added in NetBox are picked up without a restart.

import { connect } from 'node:net';
import type { CollectorConfig } from '../../config.ts';
import type { HttpCheckFact } from '../../facts.ts';
import type { Collector, CollectorContext } from '../types.ts';
import { errMsg, intervalMs, onceLogger, optBool, optNum, request } from './util.ts';

export type Probe = (url: string, timeoutMs: number, insecure: boolean) => Promise<Omit<HttpCheckFact, 'at'>>;

export function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export const probe: Probe = async (url, timeoutMs, insecure) => {
  const t0 = Date.now();
  const u = new URL(url);
  if (u.protocol === 'tcp:') {
    const port = Number(u.port);
    if (!u.hostname || !port) throw new Error(`"${url}" needs a host and port (tcp://host:port)`);
    const up = await tcpProbe(u.hostname, port, timeoutMs);
    return { up, latencyMs: up ? Date.now() - t0 : undefined };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`"${url}": only http(s):// and tcp:// are checked`);
  try {
    const res = await request(url, { timeoutMs, insecure });
    return { up: res.status > 0 && res.status < 500, status: res.status, latencyMs: Date.now() - t0 };
  } catch {
    return { up: false };
  }
};

export function createHealth(cfg: CollectorConfig, ctx: CollectorContext, check: Probe = probe): Collector {
  const timeoutMs = optNum(cfg, 'timeoutMs') ?? 5000;
  const insecure = optBool(cfg, 'insecure') ?? true; // home-lab services mostly have self-signed certs
  const once = onceLogger(ctx.log);
  return {
    id: cfg.id,
    kind: 'health',
    intervalMs: intervalMs(cfg, 30),
    domains: ['http'],
    async poll(now) {
      const targets = ctx.lab.services.filter((s) => s.url);
      await Promise.all(
        targets.map(async (s) => {
          try {
            ctx.facts.http.set(s.id, { ...(await check(s.url!, timeoutMs, insecure)), at: now });
          } catch (err) {
            once('warn', `collector "${cfg.id}": ${s.id}: ${errMsg(err)}`); // a bad URL, not a down service
          }
        }),
      );
    },
  };
}
