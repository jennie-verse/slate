import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { planMerge, validateBackup } from '../src/backup.js';
import { exportSVG, parseExcalidrawFile, safeFilename } from '../src/export.js';
import { cleanNumbers, createElement, localDay } from '../src/model.js';
import { centerOf } from '../src/geometry.js';
import { selectTool } from '../src/tools/select.js';
import { Scene } from '../src/scene.js';
import { History } from '../src/history.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/* ------------------------------------------------------- two windows */

function boardsModule() {
  const boards = new Map(), contents = new Map();
  const source = read('src/boards.js').replace(/^import[\s\S]*?from "[^"]+";$/gm, '').replace(/^export \{[\s\S]*?\};$/m, '').replaceAll('export ', '');
  const api = vm.runInNewContext(`${source}\n({ saveBoard, renameBoard })`, {
    SCHEMA_VERSION: 1, DEFAULT_CANVAS_BACKGROUND: '#fff', estimateBytes: () => 1,
    commitBoard: async (id, build) => {
      const next = build(boards.get(id), contents.get(id));
      if (next.previous && contents.has(id)) contents.set(`${id}:prev`, contents.get(id));
      if (next.content) contents.set(id, next.content);
      if (next.meta) boards.set(id, next.meta);
      return next.meta || boards.get(id);
    },
  });
  return { ...api, boards, contents };
}
const drawing = (text) => ({ elements: [{ id: text }], appState: { scrollX: 0 }, files: {} });

test('a window with an older copy cannot overwrite the board', async () => {
  const m = boardsModule();
  m.boards.set('b', { id: 'b', title: 'B', updatedAt: 1 });
  const known = m.boards.get('b');
  const first = await m.saveBoard(known, drawing('first window'));
  await assert.rejects(m.saveBoard(known, drawing('second window')), { code: 'BOARD_CHANGED' });
  assert.equal(m.contents.get('b').elements[0].id, 'first window');
  await m.saveBoard(first, drawing('next'));
  assert.equal(m.contents.get('b').elements[0].id, 'next');
});

test('a rename elsewhere is not a conflict, and a scroll is neither an edit nor a new previous version', async () => {
  const m = boardsModule();
  m.boards.set('b', { id: 'b', title: 'B', updatedAt: 1 });
  const known = await m.saveBoard(m.boards.get('b'), drawing('one'));
  await m.renameBoard('b', 'Renamed');
  const saved = await m.saveBoard(known, drawing('two'));
  assert.equal(saved.title, 'Renamed');
  assert.equal(m.contents.get('b:prev').elements[0].id, 'one');
  const before = m.boards.get('b');
  await m.saveBoard(saved, { ...drawing('two'), appState: { scrollX: 50 } }, { contentChanged: false });
  assert.equal(m.contents.get('b').appState.scrollX, 50);
  assert.equal(m.contents.get('b:prev').elements[0].id, 'one');
  assert.equal(m.boards.get('b'), before);
  // A window that is behind does not store its scroll position over new work.
  await m.saveBoard(known, { ...drawing('one'), appState: { scrollX: 99 } }, { contentChanged: false });
  assert.equal(m.contents.get('b').elements[0].id, 'two');
  assert.equal(m.contents.get('b').appState.scrollX, 50);
});

/* ------------------------------------------------------- merge restore */

const board = (id, updatedAt, o = {}) => ({ id, title: id, updatedAt, ...o });
const content = (id, text, o = {}) => ({ id, elements: [{ id: text }], appState: {}, files: {}, ...o });
const everything = (boards, contents, settings = []) => ({ boards, contents, settings });

test('merging a backup never replaces a newer board', () => {
  const local = everything([board('a', 900), board('b', 100), board('c', 900), board('gone', 950, { deletedAt: 950 })],
    [content('a', 'new'), content('b', 'old'), content('c', 'same'), content('gone', 'x')]);
  const backup = everything([board('a', 500), board('b', 500), board('c', 500), board('d', 500), board('gone', 500)],
    [content('a', 'backup'), content('b', 'backup'), content('c', 'same'), content('d', 'only'), content('gone', 'x')]);
  const plan = planMerge(local, backup);
  assert.deepEqual(plan.boards.map((row) => row.id).sort(), ['a-backup-500', 'b', 'd', 'gone']);
  assert.equal(plan.boards.find((row) => row.id === 'a-backup-500').title, 'a (from backup)');
  assert.deepEqual(plan.contents.map((row) => row.id).sort(), ['a-backup-500', 'b', 'b:prev', 'd']);
  assert.equal(plan.copies, 1);
  // The same file again adds nothing.
  const after = everything([...local.boards.filter((row) => !plan.boards.some((p) => p.id === row.id)), ...plan.boards],
    [...local.contents.filter((row) => !plan.contents.some((p) => p.id === row.id)), ...plan.contents]);
  assert.equal(planMerge(after, backup).copies, 0);
});

test('merging keeps local settings and joins the two shape libraries', () => {
  const local = everything([], [], [{ key: 'lastBoardId', value: 'mine' }, { key: 'library', value: [{ id: 'l1' }] }]);
  const plan = planMerge(local, everything([], [], [{ key: 'lastBoardId', value: 'theirs' }, { key: 'library', value: [{ id: 'l2' }] }]));
  assert.deepEqual(plan.settings.map((row) => row.key), ['library']);
  assert.deepEqual(plan.settings[0].value.map((item) => item.id).sort(), ['l1', 'l2']);
});

test('a backup row without an id is refused before anything is written', () => {
  const file = { app: 'slate', type: 'slate-backup', boards: [{ title: 'x' }], contents: [] };
  assert.throws(() => validateBackup(file), /no id/);
  assert.throws(() => validateBackup({ ...file, boards: [], contents: [{ id: 'a', elements: 'x' }] }), /damaged/);
});

/* ------------------------------------------------------- import / export */

test('numbers in imported files are made safe, good elements stay as they are', async () => {
  const good = { id: 'g', type: 'text', x: 1.5, fontSize: 20, points: undefined, custom: { keep: true } };
  assert.deepEqual(cleanNumbers(good), good);
  const evil = '20" onload="alert(1)';
  const file = JSON.stringify({ type: 'excalidraw', version: 2, elements: [
    null,
    { ...createElement('text', { text: 'hi' }), fontSize: evil, opacity: evil, angle: null, x: '12' },
    { ...createElement('arrow'), strokeWidth: evil, points: [[0, 0], ['50', evil]] },
  ] });
  const { elements } = parseExcalidrawFile(file);
  assert.equal(elements.length, 2);
  assert.equal(elements[0].x, 12);
  assert.deepEqual(elements[1].points, [[0, 0], [50, 0]]);
  const raw = JSON.parse(file).elements.filter(Boolean);
  for (const set of [elements, raw]) {
    const svg = await (await exportSVG(set, { embedFont: false })).text();
    assert.doesNotMatch(svg, /onload|NaN/);
  }
});

test('outline arrowheads are hollow in SVG, filled ones are not', async () => {
  const arrow = (endArrowhead) => exportSVG([{ ...createElement('arrow'), points: [[0, 0], [100, 0]], width: 100, endArrowhead }], { embedFont: false }).then((blob) => blob.text());
  assert.match(await arrow('triangle_outline'), /<polygon [^>]*fill="none" stroke="/);
  assert.match(await arrow('circle_outline'), /<circle [^>]*fill="none" stroke="/);
  assert.doesNotMatch(await arrow('triangle'), /<polygon [^>]*fill="none"/);
});

test('file names carry the calendar day of the device', () => {
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
  assert.equal(localDay(new Date(2026, 0, 5, 0, 1)), '2026-01-05');
  assert.ok(safeFilename('x', 'png').endsWith(`${localDay()}.png`));
});

/* ------------------------------------------------------- gestures, keys */

test('rotating a group turns every element around the centre of the group', () => {
  const make = (id, x) => ({ ...createElement('rectangle', { x, y: 0, width: 40, height: 20 }), id });
  const scene = new Scene([make('a', 0), make('b', 100)]);
  const before = ['a', 'b'].map((id) => ({ ...scene.get(id) }));
  selectTool.state = { mode: 'rotate', ids: ['a', 'b'], before, startBox: { x: 0, y: 0, width: 140, height: 20 }, startAngle: Math.PI / 2 };
  selectTool.onPointerMove({ scene, history: new History(scene), syncBindings() {}, requestRender() {}, viewport: { zoom: 1 } }, { x: 70, y: 200 });
  selectTool.state = null;
  const [ax, ay] = centerOf(scene.get('a')), [bx, by] = centerOf(scene.get('b'));
  // A quarter turn.
  assert.ok(Math.abs((ax + bx) / 2 - 70) < 1e-6 && Math.abs((ay + by) / 2 - 10) < 1e-6, 'group centre stays');
  assert.ok(Math.abs(ax - 70) < 1e-6 && Math.abs(by - ay) > 99.9, 'the row now stands upright');
});

test('a cancelled pinch does not block later touches; shortcuts read the key, not the letter', () => {
  const cancel = read('src/input.js').match(/onPointerCancel = \(event\) => \{[\s\S]*?\n  \};/)[0];
  assert.match(cancel, /this\.pinch && this\.touches\.size < 2/);
  const keys = read('src/app.js').match(/onKeyDown\(event, typing\) \{[\s\S]*?\n  \}/)[0];
  assert.match(keys, /\^Key\[A-Z\]\$/);
  assert.doesNotMatch(keys, /event\.key\.toLowerCase\(\) ===/);
});

/* ------------------------------------------------------- service worker */

test('only the app page refreshes the offline shell and only own caches answer', async () => {
  const stores = new Map([['clip-v1', new Map([['https://x.test/slate/other.js', { from: 'clip' }]])]]);
  const key = (r) => new URL(typeof r === 'string' ? r : r.url, 'https://x.test/slate/').href;
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return { put: async (r, v) => { stores.get(name).set(key(r), v); }, match: async (r) => stores.get(name).get(key(r)) };
  };
  const on = {};
  let online = true;
  vm.runInNewContext(read('sw.js'), {
    URL, Promise, Error, setTimeout: () => 0, Request: class {}, Response: { error: () => ({ type: 'error' }) },
    caches: { open, keys: async () => [...stores.keys()], delete: async () => true, match: () => { throw new Error('global match'); } },
    fetch: async (r) => { if (!online) throw new Error('offline'); return { ok: true, body: key(r), clone() { return this; } }; },
    self: { location: { origin: 'https://x.test', href: 'https://x.test/slate/sw.js' }, addEventListener: (n, f) => { on[n] = f; } },
  });
  const get = (path, mode) => { let p; on.fetch({ request: { method: 'GET', mode, url: new URL(path, 'https://x.test/slate/').href }, respondWith: (x) => { p = x; } }); return p; };
  await get('./', 'navigate');
  await get('docs/USER-GUIDE-KO.md', 'navigate');
  await get('./?x=1', 'navigate');
  assert.equal((await get('other.js', 'no-cors')).body, 'https://x.test/slate/other.js');
  online = false;
  assert.equal((await get('./', 'navigate')).body, 'https://x.test/slate/');
});
