// WhatsApp mirror page helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatPairingCode,
  formatRelative,
  isValidPhone,
  normalizePhone,
  pollDelay,
  safeHttpsUrl,
  stateLabel,
  stateTone,
} from './whatsappMirror.js';

test('state label and tone', () => {
  assert.equal(stateLabel({ state: 'open', me: { name: 'Flashfire' } }), 'Connected as Flashfire');
  assert.equal(stateLabel({ state: 'open', me: { id: '919876543210:3@s.whatsapp.net' } }), 'Connected as 919876543210');
  assert.equal(stateLabel({ state: 'open', me: null }), 'Connected');
  assert.equal(stateLabel({ state: 'logged_out' }), 'Not connected');
  assert.equal(stateLabel(null), 'Unknown state');
  assert.match(stateTone('open').pill, /emerald/);
  assert.match(stateTone('nope').pill, /slate/);
});

test('polls every 2s only during login', () => {
  assert.equal(pollDelay('qr'), 2000);
  assert.equal(pollDelay('connecting'), 2000);
  for (const state of ['open', 'logged_out', 'error', 'conflict', 'disabled', undefined]) {
    assert.equal(pollDelay(state), 15000);
  }
});

test('relative time', () => {
  const now = Date.parse('2026-01-10T12:00:00Z');
  assert.equal(formatRelative(null, now), 'Never');
  assert.equal(formatRelative('garbage', now), 'Never');
  assert.equal(formatRelative('2026-01-10T11:59:30Z', now), 'Just now');
  assert.equal(formatRelative('2026-01-10T12:05:00Z', now), 'Just now');
  assert.equal(formatRelative('2026-01-10T11:55:00Z', now), '5 min ago');
  assert.equal(formatRelative('2026-01-10T09:00:00Z', now), '3 hr ago');
  assert.equal(formatRelative('2026-01-09T12:00:00Z', now), '1 day ago');
  assert.equal(formatRelative('2026-01-07T12:00:00Z', now), '3 days ago');
});

test('phone normalization and validation', () => {
  assert.equal(normalizePhone('+91 98765-43210'), '919876543210');
  assert.equal(isValidPhone('+91 98765-43210'), true);
  assert.equal(isValidPhone('123456789'), false);
  assert.equal(isValidPhone('1234567890123456'), false);
  assert.equal(isValidPhone('91abc9876543210'), false);
  assert.equal(isValidPhone(''), false);
});

test('pairing code and link safety', () => {
  assert.equal(formatPairingCode('ABCD1234'), 'ABCD-1234');
  assert.equal(formatPairingCode('ABCD-1234'), 'ABCD-1234');
  assert.equal(safeHttpsUrl('https://discord.com/channels/1/2'), 'https://discord.com/channels/1/2');
  assert.equal(safeHttpsUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpsUrl(null), null);
});
