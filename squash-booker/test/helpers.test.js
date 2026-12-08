// Run with: npm test   (uses Node's built-in test runner, no installs needed)
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseStartTime, formatTime, parseSpots, buildGrid, isPendingUsable, PENDING_MAX_AGE_MS } = require('../uvic-squash.user.js');

test('parseStartTime reads Fusion slot labels', () => {
  assert.equal(parseStartTime('7:15 - 8:00 PM'), '19:15');
  assert.equal(parseStartTime('7:15 AM - 8:00 AM'), '07:15');
  assert.equal(parseStartTime('11:30 - 12:15 PM'), '11:30'); // crosses noon
  assert.equal(parseStartTime('12:00 - 12:45 PM'), '12:00');
  assert.equal(parseStartTime('Court 1'), null);
});

test('formatTime shows 12-hour time', () => {
  assert.equal(formatTime('19:15'), '7:15 PM');
  assert.equal(formatTime('00:30'), '12:30 AM');
  assert.equal(formatTime('12:00'), '12:00 PM');
});

test('parseSpots maps row text to 2 / 1 / 0', () => {
  assert.equal(parseSpots('7:15 - 8:00 PM 2 spots available Book Now'), 2);
  assert.equal(parseSpots('1 spot available'), 1);
  assert.equal(parseSpots('Booked'), 0);
  assert.equal(parseSpots('No spots available'), 0);
  assert.equal(parseSpots('something new'), null);
});

test('buildGrid makes courts x times with sorted times', () => {
  const g = buildGrid([
    { court: 'Court 2', time: '19:15', spots: 1, canBook: true },
    { court: 'Court 1', time: '18:30', spots: 2, canBook: true },
    { court: 'Court 1', time: '19:15', spots: 0, canBook: false },
  ]);
  assert.deepEqual(g.courts, ['Court 2', 'Court 1']);
  assert.deepEqual(g.times, ['18:30', '19:15']);
  assert.equal(g.cell('Court 1', '18:30').spots, 2);
  assert.equal(g.cell('Court 2', '18:30'), null);
});

test('isPendingUsable rejects stale or broken pending bookings', () => {
  const now = 1_000_000_000;
  const p = { date: '2026-12-09', court: 'Court 3', time: '19:15', createdAt: now - 60_000 };
  assert.equal(isPendingUsable(p, now), true);
  assert.equal(isPendingUsable({ ...p, createdAt: now - PENDING_MAX_AGE_MS - 1 }, now), false);
  assert.equal(isPendingUsable({ ...p, court: undefined }, now), false);
  assert.equal(isPendingUsable(null, now), false);
});
