// Board records — the thing excalidraw.com does not have.
//
// Board size is recorded on every save and shown in the list. That number is
// not decoration: the stage-4 entry condition is "measure how big a board
// actually gets", and this makes the measurement accumulate on its own rather
// than needing a separate exercise later (Expansion_Plan 4-3).

import {
  listBoards, getBoard, putBoardMeta, readContent, commitBoard, writeContentRaw,
  deleteBoard, restoreBoard, purgeBoard, estimateBytes, readPreviousContent,
} from "./store.js";
import { newId, DEFAULT_CANVAS_BACKGROUND } from "./model.js";
import { SCHEMA_VERSION } from "./version.js";

export const DEFAULT_APP_STATE = {
  scrollX: 0,
  scrollY: 0,
  zoom: 1,
  viewBackgroundColor: DEFAULT_CANVAS_BACKGROUND,
};

export async function createBoard(title = "Untitled") {
  const now = Date.now();
  const meta = {
    id: newId(),
    title,
    createdAt: now,
    updatedAt: now,
    elementCount: 0,
    bytes: 0,
    schemaVersion: SCHEMA_VERSION,
  };
  await putBoardMeta(meta);
  await writeContentRaw(meta.id, { elements: [], appState: { ...DEFAULT_APP_STATE }, files: {} });
  return meta;
}

export async function loadBoard(id) {
  const meta = await getBoard(id);
  if (!meta) return null;
  const content = await readContent(id);
  return {
    meta,
    elements: content?.elements || [],
    appState: { ...DEFAULT_APP_STATE, ...(content?.appState || {}) },
    files: content?.files || {},
  };
}

/** Another window saved this board after this one read it. */
export class BoardChangedError extends Error {
  constructor() {
    super("This board was changed in another window.");
    this.code = "BOARD_CHANGED";
  }
}

// A rename leaves the drawing alone, so it is not a competing change. An older
// slate keeps these two stamps as they are and only moves updatedAt.
export function onlyRenamed(stored, known) {
  return stored.renamedAt === stored.updatedAt && stored.savedAt === known.savedAt;
}

/**
 * @param {object} meta the board row this window last read or wrote
 * @param {{contentChanged?: boolean}} options false when only the view (scroll,
 *   zoom, grid) moved: that is saved without counting as an edit
 */
export async function saveBoard(meta, { elements, appState, files }, { contentChanged = true } = {}) {
  const content = { elements, appState, files: files || {} };
  const next = {
    ...meta,
    elementCount: elements.filter((element) => !element.isDeleted).length,
    bytes: contentChanged ? estimateBytes(content) : meta.bytes,
    schemaVersion: SCHEMA_VERSION,
  };
  const saved = await commitBoard(meta.id, (stored, storedContent) => {
    const inStep = !stored || stored.updatedAt === meta.updatedAt;
    if (!contentChanged) {
      return inStep && storedContent ? { content: { ...storedContent, appState } } : {};
    }
    if (!inStep && !onlyRenamed(stored, meta)) throw new BoardChangedError();
    const now = Math.max(Date.now(), (stored?.updatedAt || 0) + 1);
    return {
      content,
      previous: true,
      meta: { ...next, title: stored?.title ?? next.title, updatedAt: now, savedAt: now },
    };
  });
  return contentChanged ? saved : meta;
}

export async function renameBoard(id, title) {
  return (await commitBoard(id, (stored) => {
    if (!stored) return {};
    const now = Math.max(Date.now(), (stored.updatedAt || 0) + 1);
    return { meta: { ...stored, title, updatedAt: now, renamedAt: now } };
  })) || null;
}

export function formatBytes(bytes) {
  if (!bytes) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatDate(timestamp) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString();
}

export {
  listBoards, getBoard, deleteBoard, restoreBoard, purgeBoard, readPreviousContent,
};
