import { describe, expect, it } from 'vitest';
import { buildClients, guessGroup, normMac, pickAccessRouter, proxiedBy, recordClients, wifiTopology, type AttachedDevice } from '../derive/clients.ts';
import { FactStore } from '../facts.ts';

const dev = (mac: string, extra: Partial<AttachedDevice> = {}): AttachedDevice => ({
  mac, name: null, ip: null, conn: '5GHz', ssid: 'Home', linkMbps: 866, signal: 70, type: null, model: null, ...extra,
});

describe('home network devices', () => {
  it('normalises MACs', () => {
    expect(normMac('AA-BB-CC-DD-EE-FF')).toBe('aa:bb:cc:dd:ee:ff');
    expect(normMac('aabb.ccdd.eeff')).toBe('aa:bb:cc:dd:ee:ff');
    expect(normMac('nope')).toBeNull();
  });

  it('guesses groups from type, then model, then name', () => {
    expect(guessGroup({ type: 'Smart Phone', model: null, name: 'x' })).toBe('Phones & tablets');
    expect(guessGroup({ type: null, model: 'Roku Ultra', name: null })).toBe('TV & streaming');
    expect(guessGroup({ type: null, model: null, name: 'Kitchen Echo' })).toBe('Smart home');
    expect(guessGroup({ type: null, model: null, name: 'Xbox' })).toBe('Gaming');
    expect(guessGroup({ type: null, model: null, name: 'mystery' })).toBe('Other');
  });

  it('names, groups and marks devices online/offline', () => {
    const facts = new FactStore();
    recordClients(facts, [dev('aa:bb:cc:00:00:01', { name: 'iPhone', type: 'Smart Phone' }), dev('aa:bb:cc:00:00:02', { ip: '192.168.1.5', conn: 'wired', signal: 100 }), dev('aa:bb:cc:00:00:03')], 1000);
    recordClients(facts, [dev('aa:bb:cc:00:00:01', { type: 'Smart Phone' }), dev('aa:bb:cc:00:00:02', { ip: '192.168.1.5', conn: 'wired' })], 61_000);
    expect(facts.wifi).toMatchObject({ devices: 2, wired: 1, routerClients: 1 });
    const list = buildClients(
      facts,
      { 'AA-BB-CC-00-00-03': { name: 'Garage door', group: 'Smart home' }, 'aa:bb:cc:00:00:99': { hide: true } },
      [{ id: 'nas1', label: 'NAS 1', ip: '192.168.1.5/24' }],
      70_000,
    );
    const by = Object.fromEntries(list.map((c) => [c.mac, c]));
    expect(by['aa:bb:cc:00:00:01']).toMatchObject({ name: 'iPhone', group: 'Phones & tablets', online: true, conn: 'wifi', band: '5GHz' }); // keeps the earlier name
    expect(by['aa:bb:cc:00:00:02']).toMatchObject({ name: 'NAS 1', group: 'Lab', node: 'nas1', conn: 'wired', signal: null });
    expect(by['aa:bb:cc:00:00:03']).toMatchObject({ name: 'Garage door', group: 'Smart home', online: false, lastSeen: 1000, named: true });
    expect(list.map((c) => c.group)).toEqual(['Phones & tablets', 'Smart home', 'Lab']);
    expect(buildClients(facts, undefined, [], 61_000 + 10 * 60_000).every((c) => !c.online)).toBe(true); // stale list
  });

  it('puts Proxmox guests and UniFi gear in the right groups', () => {
    expect(guessGroup({ type: 'Network (Generic)', model: 'Ubiquiti Networks', name: 'USW' })).toBe('Network');
    const facts = new FactStore();
    recordClients(facts, [dev('bc:24:11:12:34:56', { name: 'webapp', conn: 'wired', type: 'Desktop' })], 1000);
    expect(buildClients(facts, undefined, [], 2000)[0]).toMatchObject({ name: 'webapp', group: 'Lab' });
    expect(buildClients(facts, { 'bc:24:11:12:34:56': { group: 'Computers' } }, [], 2000)[0].group).toBe('Computers');
    recordClients(facts, [dev('aa:bb:cc:00:00:07', { name: 'HP', ip: '192.168.1.7', conn: 'wired' })], 3000);
    const named = buildClients(facts, undefined, [{ id: 'pve1', label: 'Proxmox 1', ip: '192.168.1.7/24' }], 3000);
    expect(named.find((c) => c.mac === 'aa:bb:cc:00:00:07')).toMatchObject({ name: 'Proxmox 1', group: 'Lab' }); // map label beats the router's
  });

  it('finds extenders and the devices behind them', () => {
    expect(proxiedBy('02:00:5e:11:22:33', '02:00:5e:aa:bb:cc')).toBe(true); // stand-in MAC, same first 3 bytes
    expect(proxiedBy('00:00:5e:11:22:33', '00:00:5e:aa:bb:cc')).toBe(false); // globally unique MAC: on the router
    expect(proxiedBy('02:00:5f:11:22:33', '02:00:5e:aa:bb:cc')).toBe(false);
    const facts = new FactStore();
    recordClients(facts, [
      dev('02:00:5e:00:00:01', { name: 'RE extender', type: 'Extender', ip: '192.168.1.50' }),
      dev('02:00:5e:00:00:02', { name: 'Speaker', ip: '192.168.1.51' }),
      dev('00:00:5e:00:53:03', { name: 'Phone', type: 'Smart Phone', ip: '192.168.1.52' }),
      dev('00:00:5e:00:53:04', { name: 'Laptop', type: 'Laptop', ip: '192.168.1.53' }),
      dev('00:00:5e:00:53:05', { name: 'NAS', ip: '192.168.1.5', conn: 'wired' }),
    ], 1000);
    const list = buildClients(facts, { '00:00:5e:00:53:04': { via: '02:00:5e:00:00:01' } }, [{ id: 'nas', label: 'NAS', ip: '192.168.1.5/24' }], 2000);
    const by = Object.fromEntries(list.map((c) => [c.name, c]));
    expect(by['RE extender']).toMatchObject({ extender: true, via: null });
    expect(by['Speaker'].via).toBe('02:00:5e:00:00:01');
    expect(by['Phone'].via).toBeNull();
    expect(by['Laptop'].via).toBe('02:00:5e:00:00:01'); // your `via` wins
    const routers = [{ id: 'isp', ip: '10.9.9.1/24' }, { id: 'home', ip: '192.168.1.1/24' }];
    expect(pickAccessRouter(routers, list)).toBe('home');
    const w = wifiTopology(list, 'home');
    const n = Object.fromEntries(w.nodes.map((x) => [x.label, x]));
    expect(n['RE extender']).toMatchObject({ kind: 'mesh', parent: 'home', wifiClients: 2 });
    expect(n['Speaker'].parent).toBe('wifi:02:00:5e:00:00:01');
    expect(n['Phone']).toMatchObject({ parent: 'home', kind: 'device', wifi: { band: '5GHz' } });
    expect(n['Laptop'].kind).toBe('laptop');
    expect(n['NAS']).toBeUndefined(); // wired, and already on the map
    expect(w.direct).toBe(1);
    expect(w.links).toEqual([expect.objectContaining({ from: 'home', to: 'wifi:02:00:5e:00:00:01', medium: 'wifi', measured: false })]);
  });

  it('forgets devices not seen for a week', () => {
    const facts = new FactStore();
    recordClients(facts, [dev('aa:bb:cc:00:00:01')], 0);
    recordClients(facts, [dev('aa:bb:cc:00:00:02')], 8 * 24 * 3600_000);
    expect([...facts.clients.keys()]).toEqual(['aa:bb:cc:00:00:02']);
  });
});
