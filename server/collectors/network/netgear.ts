// Netgear router collector (Nighthawk / Orbi): internet traffic from the router's own SOAP API.
//
// The router's Traffic Meter counts today's upload and download in MB; polling it turns those
// counters into WAN rates, written as the iface "<device>/<wan>" (in = download, out = upload) so
// the internet link on the map is measured. Where the firmware reports it, the router's CPU and
// memory go to the Hosts panel too.
//
// Once a minute it also reads the router's attached-devices list (every phone, TV and laptop it
// has handed an address to, with Wi-Fi band and signal), which feeds the Wi-Fi counts and the
// Devices page. `clients: false` turns that off.
//
// Needs the router's admin login (the SOAP API has no read-only account) and, on most firmware,
// the Traffic Meter switched on (Advanced → Advanced Setup → Traffic Meter, no limit).
// GET /currentsetting.htm on the router shows the SOAP port (SOAP_HTTPs_Port) and LoginMethod.

import type { CollectorConfig } from '../../config.ts';
import { normMac, recordClients, type AttachedDevice } from '../../derive/clients.ts';
import type { Collector, CollectorContext } from '../types.ts';
import { errMsg, intervalMs, onceLogger, optBool, optList, optNum, optStr, reqStr, request, stripSlash } from './util.ts';

const PREFIX = 'urn:NETGEAR-ROUTER:service:';
const SESSION_ID = 'A7D88AE69687E58D9A00'; // fixed value every Netgear SOAP client sends
const MB = 1024 * 1024;

export function soapEnvelope(service: string, method: string, params: Record<string, string> = {}): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const args = Object.entries(params).map(([k, v]) => `  <${k}>${esc(v)}</${k}>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8" standalone="no"?>
<SOAP-ENV:Envelope xmlns:SOAPSDK1="http://www.w3.org/2001/XMLSchema" xmlns:SOAPSDK2="http://www.w3.org/2001/XMLSchema-instance" xmlns:SOAPSDK3="http://schemas.xmlsoap.org/soap/encoding/" xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
<SOAP-ENV:Header>
<SessionID>${SESSION_ID}</SessionID>
</SOAP-ENV:Header>
<SOAP-ENV:Body>
<M1:${method} xmlns:M1="${PREFIX}${service}:1">
${args}
</M1:${method}>
</SOAP-ENV:Body>
</SOAP-ENV:Envelope>
`;
}

/** The simple `<Name>value</Name>` elements of a SOAP response, plus its ResponseCode. */
export function parseSoap(xml: string): { code: string | null; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  for (const m of xml.matchAll(/<([A-Za-z][\w]*)>([^<]*)<\/\1>/g)) fields[m[1]] = m[2].trim();
  return { code: fields.ResponseCode ?? null, fields };
}

/**
 * "12.34" → bytes. Newer firmware groups thousands ("2,263"); week/month fields look like
 * "3,356/559.47" (total/average): take the total.
 */
export function mbToBytes(v: string | undefined): number | null {
  if (v == null || v === '') return null;
  const n = Number(v.split('/')[0].replace(/,/g, '').trim());
  return Number.isFinite(n) && n >= 0 ? Math.round(n * MB) : null;
}

/** The router's connection type → "wired" or a band name like "5GHz". */
export function connOf(v: string | undefined): string {
  const s = (v ?? '').trim();
  if (!s || /^(wired|ethernet|lan)$/i.test(s)) return 'wired';
  const m = /^([\d.]+)\s*G(?:Hz)?\b/i.exec(s);
  return m ? `${m[1]}GHz` : s;
}

const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
const nameOf = (v: string | undefined) => {
  const s = unescapeXml((v ?? '').trim());
  return !s || /^(<unknown>|unknown|--|-)$/i.test(s) ? null : s;
};
const numOf = (v: string | undefined) => {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) ? n : null;
};

/**
 * The attached-devices list: `GetAttachDevice2`'s `<Device>` elements, or the older
 * `GetAttachDevice` string ("count@1;IP;Name;MAC;Type;Speed;Signal;Allow@2;…").
 */
export function parseAttachedDevices(xml: string): AttachedDevice[] {
  const out = new Map<string, AttachedDevice>();
  const blocks = [...xml.matchAll(/<Device>([\s\S]*?)<\/Device>/g)];
  for (const [, block] of blocks) {
    const f: Record<string, string> = {};
    for (const m of block.matchAll(/<([A-Za-z]\w*)>([^<]*)<\/\1>/g)) f[m[1]] = m[2].trim();
    const mac = normMac(f.MAC);
    if (!mac) continue;
    out.set(mac, {
      mac,
      name: nameOf(f.Name),
      ip: f.IP || null,
      conn: connOf(f.ConnectionType),
      ssid: nameOf(f.SSID),
      linkMbps: numOf(f.Linkspeed),
      signal: numOf(f.SignalStrength),
      type: nameOf(f.DeviceTypeNameV2) ?? nameOf(f.DeviceTypeName),
      model: nameOf(f.DeviceModel),
    });
  }
  if (!blocks.length) {
    const old = /<NewAttachDevice>([^<]*)</.exec(xml)?.[1];
    for (const entry of unescapeXml(old ?? '').split('@').slice(1)) {
      const [, ip, name, macRaw, type, speed, signal] = entry.split(';');
      const mac = normMac(macRaw);
      if (!mac) continue;
      out.set(mac, { mac, name: nameOf(name), ip: ip || null, conn: connOf(type), ssid: null, linkMbps: numOf(speed), signal: numOf(signal), type: null, model: null });
    }
  }
  return [...out.values()];
}

export { recordClients };

export class SoapError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function createNetgear(cfg: CollectorConfig, ctx: CollectorContext): Collector {
  const url = stripSlash(reqStr(cfg, 'url', 'e.g. https://192.168.1.1 (the SOAP port from /currentsetting.htm)'));
  const username = optStr(cfg, 'username') ?? 'admin';
  const password = reqStr(cfg, 'password', "the router's admin password");
  const device = reqStr(cfg, 'device', 'NetBox device name of the router');
  const wan = optStr(cfg, 'wan') ?? 'wan0';
  // Extra iface keys to write the same counters to — e.g. an ISP box in front that serves only this router.
  const mirror = optList(cfg, 'mirror') ?? [];
  const insecure = optBool(cfg, 'insecure') ?? true; // the router's certificate is self-signed
  const timeoutMs = optNum(cfg, 'timeoutMs');
  const endpoint = `${url}/soap/server_sa/`;
  const once = onceLogger(ctx.log);
  let cookie = '';
  let loggedIn = false;
  let systemInfo = true; // turned off if the firmware doesn't have GetSystemInfo
  const clientsOn = optBool(cfg, 'clients') ?? true;
  const clientsEveryMs = (optNum(cfg, 'clientsInterval') ?? 60) * 1000;
  // Newer firmware has GetAttachDevice2; older only GetAttachDevice. null = neither works here.
  let attachMethods: string[] | null = ['GetAttachDevice2', 'GetAttachDevice'];
  let lastClients = -Infinity;

  async function call(service: string, method: string, params: Record<string, string> = {}) {
    const res = await request(endpoint, {
      method: 'POST',
      // Header names in their usual capitalisation: the router's web server matches "Cookie" literally
      // and ignores a lower-case "cookie" (the session then looks signed out, ResponseCode 401).
      headers: {
        SOAPAction: `${PREFIX}${service}:1#${method}`,
        'content-type': 'multipart/form-data', // what Netgear's own clients send; some firmware insists
        'Cache-Control': 'no-cache',
        'User-Agent': 'SOAP Toolkit 3.0',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: soapEnvelope(service, method, params),
      insecure,
      timeoutMs,
    });
    const setCookie = res.headers['set-cookie'];
    if (setCookie?.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
    if (res.status !== 200) throw new SoapError(String(res.status), `HTTP ${res.status} from ${endpoint} (${method})`);
    const { code, fields } = parseSoap(res.body);
    if (code != null && code !== '000' && code !== '0') throw new SoapError(code, `${method}: router answered ResponseCode ${code}`);
    return { fields, body: res.body };
  }

  async function login() {
    try {
      await call('DeviceConfig', 'SOAPLogin', { Username: username, Password: password });
    } catch (err) {
      if (err instanceof SoapError && (err.code === '401' || err.code === '001')) {
        throw new Error(`login as "${username}" refused — check the router's admin username/password`);
      }
      throw err;
    }
    loggedIn = true;
  }

  async function readClients(now: number) {
    while (attachMethods?.length) {
      try {
        const list = parseAttachedDevices((await authed('DeviceInfo', attachMethods[0])).body);
        if (!list.length) {
          once('warn', `collector "${cfg.id}": the router's device list came back empty`);
          return;
        }
        recordClients(ctx.facts, list, now);
        return;
      } catch (err) {
        // Network trouble or a lost session: try again next minute. Any other answer: this method isn't here.
        if (!(err instanceof SoapError) || err.code === '401') throw err;
        attachMethods.shift();
        if (!attachMethods.length) {
          attachMethods = null;
          once('warn', `collector "${cfg.id}": this firmware won't list attached devices (${errMsg(err)})`);
        }
      }
    }
  }

  /** A call that logs in first, and once more if the router has dropped the session. */
  async function authed(service: string, method: string) {
    if (!loggedIn) await login();
    try {
      return await call(service, method);
    } catch (err) {
      if (!(err instanceof SoapError) || err.code !== '401') throw err;
      loggedIn = false;
      await login();
      return call(service, method);
    }
  }

  return {
    id: cfg.id,
    kind: 'netgear',
    intervalMs: intervalMs(cfg, 10),
    domains: clientsOn ? ['ifaces', 'wifi'] : ['ifaces'],
    async poll(now) {
      const t = (await authed('DeviceConfig', 'GetTrafficMeterStatistics')).fields;
      const down = mbToBytes(t.NewTodayDownload);
      const up = mbToBytes(t.NewTodayUpload);
      if (down == null || up == null) {
        throw new Error('no traffic counters from the router — turn on its Traffic Meter (Advanced → Advanced Setup → Traffic Meter, no limit)');
      }
      // Counters reset at midnight; the fact store drops the one negative delta rather than reporting it.
      for (const key of [`${device}/${wan}`, ...mirror]) ctx.facts.setIface(key, { inOctets: down, outOctets: up, up: true }, now);

      if (systemInfo) {
        try {
          const s = (await authed('DeviceInfo', 'GetSystemInfo')).fields;
          const cpu = Number(s.NewCPUUtilization);
          const mem = Number(s.NewMemoryUtilization);
          if (Number.isFinite(cpu) || Number.isFinite(mem)) {
            ctx.facts.hosts.set(device, {
              cpuPct: Number.isFinite(cpu) ? cpu : null,
              memPct: Number.isFinite(mem) ? mem : null,
              tempC: null,
              uptimeS: null,
              at: now,
            });
          } else systemInfo = false;
        } catch (err) {
          systemInfo = false;
          once('info', `collector "${cfg.id}": no CPU/memory from this firmware (${errMsg(err)})`);
        }
      }

      if (clientsOn && now - lastClients >= clientsEveryMs) {
        lastClients = now;
        await readClients(now);
      }
    },
  };
}
