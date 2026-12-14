import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatGroupHint, groupHints, grouphintTags, parseGroupHint, GROUPHINT } from './grouping.js';

test('group hints parse in all the forms found in a real registry', () => {
  assert.deepEqual(parseGroupHint('Service 01:Video 1'), { group: 'Service 01', role: 'Video 1' });
  assert.deepEqual(parseGroupHint('Receive2:Audio:device'), { group: 'Receive2', role: 'Audio', scope: 'device' });
  assert.deepEqual(parseGroupHint('[1,1,1]:vis02'), { group: '[1,1,1]', role: 'vis02' });
  assert.equal(parseGroupHint('no-role'), null);
  assert.equal(parseGroupHint(''), null);
  assert.equal(formatGroupHint({ group: 'A', role: 'B', scope: 'node' }), 'A:B:node');
});

test('every port is in the group of its node, a copy with its original role', () => {
  const hints = groupHints(
    [
      { key: 'p1', format: 'video', label: 'Service 01 Video', origin: { hint: 'Service 01:Video 1', deviceId: 'vb' } },
      { key: 'p2', format: 'audio', label: 'Service 01 Audio', origin: { hint: 'Service 01:Audio 1', deviceId: 'vb' } },
      { key: 'p3', format: 'audio', label: 'HotelRadio', origin: { hint: null, deviceId: 'x' } },
      { key: 'free', format: 'video', label: 'Studio feed 1' },
    ],
    'ZDF Demo',
  );
  // One group for all four — a controller showed the hinted and the unhinted copies as
  // the same device twice while the originals' groups were taken over.
  assert.deepEqual(hints.get('p1'), { group: 'ZDF Demo', role: 'Video 1' });
  assert.deepEqual(hints.get('p2'), { group: 'ZDF Demo', role: 'Audio 1' });
  assert.deepEqual(hints.get('p3'), { group: 'ZDF Demo', role: 'HotelRadio' }, 'no original role: its name');
  assert.deepEqual(hints.get('free'), { group: 'ZDF Demo', role: 'Studio feed 1' });
});

test('a role is unique in the node group: ports that would share one take their names', () => {
  const hints = groupHints(
    [
      { key: 'a', format: 'video', label: 'SDI A Video', origin: { hint: 'Receive0:Video:device', deviceId: 'cardA' } },
      { key: 'b', format: 'video', label: 'SDI B Video', origin: { hint: 'Receive0:Video:device', deviceId: 'cardB' } },
      { key: 'c', format: 'audio', label: 'SDI A Audio', origin: { hint: 'Receive0:Audio:device', deviceId: 'cardA' } },
      { key: 'd', format: 'audio', label: 'Twin' },
      { key: 'e', format: 'audio', label: 'Twin' },
      { key: 'f', format: 'audio' },
    ],
    'Pool',
  );
  assert.equal(hints.get('a')!.role, 'SDI A Video');
  assert.equal(hints.get('b')!.role, 'SDI B Video');
  assert.deepEqual(hints.get('c'), { group: 'Pool', role: 'Audio' }, 'unique as it is, no scope of the original');
  assert.deepEqual([hints.get('d')!.role, hints.get('e')!.role], ['Twin', 'Twin 2'], 'even the names are the same');
  assert.deepEqual(hints.get('f'), { group: 'Pool', role: 'Audio 1' }, 'nothing to name it by');
});

test('a device copied 1:1 keeps the groups of its original', () => {
  const kept = { deviceId: 'vb', kept: true };
  const hints = groupHints(
    [
      { key: 'v', format: 'video', label: 'Service 01 Video', origin: { ...kept, hint: 'Service 01:Video 1' } },
      { key: 'a', format: 'audio', label: 'Service 01 Audio', origin: { ...kept, hint: 'Service 01:Audio 1:device' } },
      { key: 'bare', format: 'audio', label: 'Talkback', origin: { ...kept, hint: null } },
      { key: 'renamed', format: 'data', label: 'Anc', role: 'Untertitel', origin: { ...kept, hint: 'Service 01:Anc 1' } },
      { key: 'moved', format: 'video', label: 'PGM', group: 'Gallery', origin: { ...kept, hint: 'Service 02:Video 1' } },
      // Not of the original: a copy from elsewhere and a free receiver, added by hand.
      { key: 'guest', format: 'video', label: 'CAM 9', origin: { hint: 'IP OUT 0:Video', deviceId: 'other' } },
      { key: 'free', format: 'audio', label: 'Return' },
    ],
    'ZDF Demo',
  );
  assert.deepEqual(hints.get('v'), { group: 'Service 01', role: 'Video 1' });
  assert.deepEqual(hints.get('a'), { group: 'Service 01', role: 'Audio 1', scope: 'device' }, 'the scope too');
  assert.equal(hints.has('bare'), false, 'no hint on the original, none here');
  assert.deepEqual(hints.get('renamed'), { group: 'Service 01', role: 'Untertitel' }, 'a typed role wins');
  assert.deepEqual(hints.get('moved'), { group: 'Gallery', role: 'Video 1' }, 'a typed group wins');
  assert.deepEqual(hints.get('guest'), { group: 'ZDF Demo', role: 'Video' }, 'the rule for everything else');
  assert.deepEqual(hints.get('free'), { group: 'ZDF Demo', role: 'Return' });
});

test('a colon in a name does not cut the hint', () => {
  const hints = groupHints([{ key: 'p', format: 'audio', label: 'Studio 1: Mix' }], 'Haus: Nord');
  assert.equal(formatGroupHint(hints.get('p')!), 'Haus - Nord:Studio 1 - Mix');
  assert.deepEqual(parseGroupHint(formatGroupHint(hints.get('p')!)), { group: 'Haus - Nord', role: 'Studio 1 - Mix' });
});

test('without a node name only what the operator grouped has a hint', () => {
  const hints = groupHints([
    { key: 'p1', format: 'video', label: 'A', origin: { hint: 'Service 01:Video 1', deviceId: 'vb' } },
    { key: 'p2', format: 'video', label: 'B', group: 'Cam 1' },
  ]);
  assert.equal(hints.has('p1'), false);
  assert.deepEqual(hints.get('p2'), { group: 'Cam 1', role: 'Video 1' });
});

test('a group typed by the operator wins, roles derived per format for free receivers', () => {
  const hints = groupHints([
    { key: 'v', format: 'video', group: 'Cam 1' },
    { key: 'a1', format: 'audio', group: 'Cam 1' },
    { key: 'a2', format: 'audio', group: 'Cam 1' },
    { key: 'd', format: 'data', group: 'Cam 2' },
    { key: 'copy', format: 'video', group: 'Gallery', origin: { hint: 'Service 01:Video 1', deviceId: 'vb' } },
    { key: 'none', format: 'video', group: '  ' },
  ]);
  assert.deepEqual(hints.get('v'), { group: 'Cam 1', role: 'Video 1' });
  assert.deepEqual(hints.get('a1'), { group: 'Cam 1', role: 'Audio 1' });
  assert.deepEqual(hints.get('a2'), { group: 'Cam 1', role: 'Audio 2' });
  assert.deepEqual(hints.get('d'), { group: 'Cam 2', role: 'Data 1' });
  assert.deepEqual(hints.get('copy'), { group: 'Gallery', role: 'Video 1' }, 'the original role is kept');
  assert.equal(hints.has('none'), false);
});

test('tags carry the hint in the registered form', () => {
  assert.deepEqual(grouphintTags({ group: 'Cam 1', role: 'Video 1' }), { [GROUPHINT]: ['Cam 1:Video 1'] });
  assert.deepEqual(grouphintTags(undefined), {});
});

test('a role typed by the operator replaces the original or derived one', () => {
  const hints = groupHints([
    { key: 'a1', format: 'audio', group: 'Cam 1', role: 'Ton L/R' },
    { key: 'a2', format: 'audio', group: 'Cam 1' },
    { key: 'copy', format: 'video', role: 'Programm', origin: { hint: 'Service 01:Video 1:device', deviceId: 'vb' } },
    { key: 'lonely', format: 'audio', role: 'Ton 5.1' },
  ]);
  assert.deepEqual(hints.get('a1'), { group: 'Cam 1', role: 'Ton L/R' });
  // Own roles do not take a number, so the next derived one is still "Audio 1".
  assert.deepEqual(hints.get('a2'), { group: 'Cam 1', role: 'Audio 1' });
  assert.equal(hints.has('copy'), false, 'no node name given, and the original group is not taken over');
  assert.equal(hints.has('lonely'), false, 'a role without any group is no group');

  const inNode = groupHints([{ key: 'copy', format: 'video', label: 'PGM', role: 'Programm', origin: { hint: 'Service 01:Video 1:device', deviceId: 'vb' } }], 'Pool');
  assert.deepEqual(inNode.get('copy'), { group: 'Pool', role: 'Programm' }, 'the node group, own role');
});
