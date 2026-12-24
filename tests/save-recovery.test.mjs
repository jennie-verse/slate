import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
const classSource = source.slice(source.indexOf('class SlateApp {'), source.indexOf('\nfunction checkboxRow'));
function appHarness(globals = {}) {
  const App = vm.runInNewContext(`${classSource}; SlateApp`, {
    clearTimeout() {}, setTimeout() {}, SAVE_DEBOUNCE: 500,
    journal: { recordActivity: async () => {} }, toast() {}, console: { warn() {} },
    ...globals,
  });
  const app = Object.create(App.prototype);
  Object.assign(app, {
    board: { id: 'board', title: 'Keep me' }, boardEpoch: 0, saveGeneration: 0, savePromise: null,
    editing: null, files: {}, viewport: { scrollX: 0, scrollY: 0, zoom: 1 }, grid: { enabled: false },
    background: '#fff', journalContentFingerprint: null, elements: [{ id: 'first' }],
    pruneFiles() {}, contentFingerprint: () => null, cancelGesture() {},
    usageSessions: { clearItem() { throw new Error('must not leave failed board'); } },
  });
  app.scene = { toJSON: () => structuredClone(app.elements), all: () => app.elements };
  return app;
}

test('save calls share a queue and keep edits made during a storage write', async () => {
  const pending = [], writes = [];
  const app = appHarness({ saveBoard: (meta, content) => new Promise(resolve => {
    writes.push(structuredClone(content)); pending.push(() => resolve(meta));
  }) });
  const first = app.saveNow();
  app.elements.push({ id: 'latest' });
  app.scheduleSave();
  const second = app.saveNow({ blocking: true });
  pending.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 2);
  assert.equal(writes[0].elements.length, 1);
  assert.equal(writes[1].elements.length, 2);
  assert.notEqual(app.saveState, 'saved');
  pending.shift()();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(app.saveState, 'saved');
});

test('nothing is written when nothing changed since the last save', async () => {
  let writes = 0;
  const app = appHarness({ saveBoard: async meta => { writes += 1; return meta; } });
  await app.saveNow();
  await app.saveNow({ blocking: true });
  assert.equal(writes, 1);
  app.viewport.scrollX = 40;
  await app.saveNow();
  assert.equal(writes, 2);
});

test('a board changed in another window keeps this version as a copy', async () => {
  const writes = [];
  const app = appHarness({
    LAST_BOARD_KEY: 'lastBoardId', writeSetting: async () => {},
    createBoard: async title => ({ id: 'copy', title }),
    saveBoard: async (meta, payload) => {
      if (meta.id === 'board') throw Object.assign(new Error('changed'), { code: 'BOARD_CHANGED' });
      writes.push([meta.id, payload.elements[0].id]); return meta;
    },
  });
  app.usageSessions = { start() {} };
  assert.equal(await app.saveNow(), true);
  assert.equal(app.board.title, 'Keep me (copy)');
  assert.deepEqual(writes, [['copy', 'first']]);
  assert.equal(app.saveState, 'saved');
});

test('changes cut off by a reload are put back when the board opens again', () => {
  const saved = new Map();
  const localStorage = { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v), removeItem: k => saved.delete(k) };
  const open = (elements, updatedAt = 7) => {
    const app = appHarness({ localStorage, UNSAVED_KEY: 'slate.unsaved', setFileSource() {} });
    app.elements = structuredClone(elements);
    app.scene.replaceAll = list => { app.elements = structuredClone(list); };
    app.board.updatedAt = updatedAt;
    app.savedMark = app.contentMark();
    return app;
  };
  const disk = [{ id: 'a', version: 1, versionNonce: 1 }, { id: 'b', version: 1, versionNonce: 2 }];
  const app = open(disk);
  app.keepUnsaved();
  assert.equal(saved.size, 0, 'nothing is kept when everything is saved');
  Object.assign(app.elements[1], { version: 2, isDeleted: true });
  app.elements.push({ id: 'c', version: 1, versionNonce: 3, fileId: 'F' });
  app.files = { F: { id: 'F' }, unused: {} };
  app.keepUnsaved();
  const kept = saved.get('slate.unsaved');
  assert.deepEqual(JSON.parse(kept).elements.map(e => e.id), ['b', 'c'], 'only what is not on disk');

  const again = open(disk);
  again.restoreUnsaved();
  assert.deepEqual(again.elements.map(e => [e.id, !!e.isDeleted]), [['a', false], ['b', true], ['c', false]]);
  assert.deepEqual(Object.keys(again.files), ['F']);
  assert.notEqual(again.contentMark(), again.savedMark, 'the next save writes it');
  assert.equal(saved.size, 0);

  saved.set('slate.unsaved', kept);
  const newer = open(disk, 8);
  newer.restoreUnsaved();
  assert.equal(newer.elements.length, 2, 'a board saved after all, or changed elsewhere, stays as it is');
  assert.equal(saved.size, 0);
});

test('failed local save keeps the current board and prevents a destructive switch', async () => {
  const app = appHarness({
    saveBoard: async () => { throw new Error('quota exceeded'); },
    loadBoard: () => { throw new Error('must not load another board'); },
  });
  assert.equal(await app.openBoard('other'), false);
  assert.equal(app.board.id, 'board');
  assert.equal(app.scene.toJSON()[0].id, 'first');
  assert.equal(app.saveState, 'error');
});

test('full backup receives the visible board even if its disk save failed', async () => {
  let options;
  const app = appHarness({
    saveBoard: async () => { throw new Error('quota exceeded'); },
    downloadBackup: async value => { options = value; return { boards: 1, filename: 'backup.json' }; },
  });
  app.elements.push({ id: 'unsaved' });
  await app.doBackup();
  assert.equal(options.currentBoard.meta.id, 'board');
  assert.equal(options.currentBoard.content.elements[1].id, 'unsaved');
});

test('restore saves before replacing data, then loads without flushing the old scene over it', async () => {
  const events = [];
  const app = appHarness({
    pickFile: async () => ({ text: async () => '{}' }), confirmDialog: async () => true,
    saveBoard: async meta => { events.push('save'); return meta; },
    restoreBackup: async () => { events.push('restore'); return { boards: 1 }; },
    listBoards: async () => [{ id: 'board' }],
  });
  app.openBoard = async (id, options) => { assert.equal(id, 'board'); assert.equal(options.flush, false); events.push('open'); };
  app.refreshProps = () => {};
  await app.doRestore();
  assert.deepEqual(events, ['save', 'restore', 'open']);
});

test('recovery backup overlays the live board while preserving other saved boards', async () => {
  const backupSource = readFileSync(new URL('../src/backup.js', import.meta.url), 'utf8');
  const body = backupSource.slice(backupSource.indexOf('export async function buildBackup'), backupSource.indexOf('export async function downloadBackup')).replace('export ', '');
  const disk = { boards: [{ id: 'board' }, { id: 'other' }], contents: [{ id: 'board', elements: [] }, { id: 'other', elements: [{ id: 'safe' }] }], settings: [] };
  const build = vm.runInNewContext(`${body}; buildBackup`, {
    exportEverything: async () => structuredClone(disk), estimateBytes: () => 99,
    SCHEMA_VERSION: 1, APP_BUILD: 'test', BACKUP_TYPE: 'slate-backup',
    exportActivityLedger: () => [], exportSessionLedger: () => [],
  });
  const backup = await build({ currentBoard: { meta: { id: 'board', title: 'Live' }, content: { elements: [{ id: 'unsaved' }, { id: 'deleted', isDeleted: true }], files: {} } } });
  assert.equal(backup.contents.find(row => row.id === 'board').elements[0].id, 'unsaved');
  assert.equal(backup.contents.find(row => row.id === 'other').elements[0].id, 'safe');
  assert.equal(backup.boards.find(row => row.id === 'board').elementCount, 1);
  assert.equal(backup.boards.length, 2);
});

test('legacy fresh-start entry point never removes user storage', async () => {
  const resetSource = readFileSync(new URL('../src/fresh-start.js', import.meta.url), 'utf8');
  const ready = vm.runInNewContext(resetSource.replace('export const ready', 'const ready') + '\nready', {
    localStorage: new Proxy({}, { get() { throw new Error('startup accessed destructive storage'); } }),
    indexedDB: new Proxy({}, { get() { throw new Error('startup accessed destructive storage'); } }),
  });
  await ready;
});
