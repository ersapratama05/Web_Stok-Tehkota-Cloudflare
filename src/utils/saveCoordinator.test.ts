import test from 'node:test';
import assert from 'node:assert/strict';
import { getRecordKey, RecordSaveCoordinator } from './saveCoordinator';

test('RecordSaveCoordinator serializes autosave and manual save per record and passes latest updatedAt', async () => {
  const coordinator = new RecordSaveCoordinator({ deviceId: 'dev_sompok_1', tabId: 'tab_1' });
  const key = getRecordKey('Sompok', '2026-12-19');
  coordinator.setKnownUpdatedAt(key, '2026-12-19T10:00:00.000Z', { force: true });

  const order: string[] = [];
  const usedExpected: Array<string | null> = [];

  const autosavePromise = coordinator.runExclusive(key, async () => {
    order.push('autosave_start');
    usedExpected.push(coordinator.getKnownUpdatedAt(key));
    await new Promise((r) => setTimeout(r, 35));
    coordinator.setKnownUpdatedAt(key, '2026-12-19T10:00:05.000Z');
    order.push('autosave_end');
    return '2026-12-19T10:00:05.000Z';
  });

  assert.equal(coordinator.isBusy(key), true);

  const manualPromise = coordinator.runExclusive(key, async () => {
    order.push('manual_start');
    usedExpected.push(coordinator.getKnownUpdatedAt(key));
    coordinator.setKnownUpdatedAt(key, '2026-12-19T10:00:10.000Z');
    order.push('manual_end');
    return '2026-12-19T10:00:10.000Z';
  });

  const [r1, r2] = await Promise.all([autosavePromise, manualPromise]);
  assert.equal(r1, '2026-12-19T10:00:05.000Z');
  assert.equal(r2, '2026-12-19T10:00:10.000Z');
  assert.deepEqual(order, ['autosave_start', 'autosave_end', 'manual_start', 'manual_end']);
  assert.deepEqual(usedExpected, ['2026-12-19T10:00:00.000Z', '2026-12-19T10:00:05.000Z']);
  assert.equal(coordinator.isBusy(key), false);
});

test('RecordSaveCoordinator keeps Sompok and Suyudono queues independent and survives errors', async () => {
  const coordinator = new RecordSaveCoordinator({ deviceId: 'dev_owner', tabId: 'tab_owner' });
  const sompokKey = getRecordKey('Sompok', '2026-12-19');
  const suyudonoKey = getRecordKey('Suyudono', '2026-12-19');

  const events: string[] = [];

  const failingTask = coordinator
    .runExclusive(sompokKey, async () => {
      events.push('sompok_1_fail');
      throw new Error('network drop');
    })
    .catch(() => 'recovered');

  const nextSompokTask = coordinator.runExclusive(sompokKey, async () => {
    events.push('sompok_2_ok');
    return 'ok';
  });

  const suyudonoTask = coordinator.runExclusive(suyudonoKey, async () => {
    events.push('suyudono_parallel');
    return 'parallel';
  });

  const [res1, res2, res3] = await Promise.all([failingTask, nextSompokTask, suyudonoTask]);
  assert.equal(res1, 'recovered');
  assert.equal(res2, 'ok');
  assert.equal(res3, 'parallel');
  assert.ok(events.includes('suyudono_parallel'));
  assert.ok(events.indexOf('sompok_1_fail') < events.indexOf('sompok_2_ok'));
});

test('RecordSaveCoordinator accurately distinguishes same-tab, same-device, and external-device events', () => {
  const coordinator = new RecordSaveCoordinator({ deviceId: 'dev_a', tabId: 'tab_1' });
  coordinator.markOwnMutation('mut_own_1');

  // Same tab via clientId
  assert.equal(coordinator.isSameTabEvent({ sourceClientId: 'tab_1' }), true);
  // Same tab via own mutationId
  assert.equal(coordinator.isSameTabEvent({ sourceMutationId: 'mut_own_1' }), true);
  // Same tab via record metadata
  assert.equal(coordinator.isSameTabEvent({ record: { lastClientId: 'tab_1' } }), true);
  // Second tab on same device
  assert.equal(coordinator.isSameTabEvent({ sourceClientId: 'tab_2' }), false);
  assert.equal(coordinator.isSameDeviceEvent({ sourceDeviceId: 'dev_a' }), true);
  assert.equal(coordinator.isSameDeviceEvent({ record: { lastDeviceId: 'dev_a' } }), true);
  // External device
  assert.equal(coordinator.isSameTabEvent({ sourceClientId: 'tab_ext', sourceMutationId: 'mut_ext' }), false);
  assert.equal(coordinator.isSameDeviceEvent({ sourceDeviceId: 'dev_b' }), false);
  assert.equal(coordinator.isSameDeviceEvent({ record: { lastDeviceId: 'dev_b' } }), false);
  // Known updatedAt never regresses on non-forced updates
  const key = getRecordKey('Sompok', '2026-12-19');
  coordinator.setKnownUpdatedAt(key, '2026-12-19T12:00:00.000Z');
  coordinator.setKnownUpdatedAt(key, '2026-12-19T11:00:00.000Z');
  assert.equal(coordinator.getKnownUpdatedAt(key), '2026-12-19T12:00:00.000Z');
  coordinator.setKnownUpdatedAt(key, '2026-12-19T13:00:00.000Z');
  assert.equal(coordinator.getKnownUpdatedAt(key), '2026-12-19T13:00:00.000Z');
});
