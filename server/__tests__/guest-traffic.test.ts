import { describe, expect, it } from 'vitest';
import { FactStore } from '../facts.ts';
import { SnapshotBuilder } from '../snapshot.ts';
import { guestIfaceKey } from '../collectors/network/proxmox.ts';
import { exampleConfig } from './helpers.ts';

describe('guest traffic on service tiles', () => {
  it('shows a running guest’s rates on its tile, and nothing once it stops', () => {
    const lab = exampleConfig();
    const svc = lab.services[0];
    lab.services = [{ ...svc, container: '105' }];
    const facts = new FactStore();
    const builder = new SnapshotBuilder(lab, facts);
    facts.containers.set('105', { name: '105', host: svc.host, state: 'running', at: 0 });
    facts.setIface(guestIfaceKey('105'), { inOctets: 0, outOctets: 0 }, 0);
    facts.containers.set('105', { name: '105', host: svc.host, state: 'running', at: 10_000 });
    facts.setIface(guestIfaceKey('105'), { inOctets: 1_250_000, outOctets: 125_000 }, 10_000);
    const tile = builder.build(10_000).services[0];
    expect(tile.state).toBe('running');
    expect(tile.downBps).toBeCloseTo(1_000_000, -3);
    expect(tile.upBps).toBeCloseTo(100_000, -2);

    facts.containers.set('105', { name: '105', host: svc.host, state: 'exited', at: 11_000 });
    expect(builder.build(11_000).services[0].downBps).toBeUndefined();
  });
});
