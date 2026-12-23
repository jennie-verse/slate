// Whole-app backup and restore.
//
// The envelope matches the other apps (schemaVersion + exportedAt + app), so a
// backup is recognisable months later and the restore path can refuse a file
// written by a newer build instead of half-reading it (migrate.js).

import { SCHEMA_VERSION, APP_BUILD } from "./version.js";
import { exportEverything, importEverything, estimateBytes } from "./store.js";
import { migrate, SchemaTooNewError, readSchemaVersion } from "./migrate.js";
import { shareOrDownload } from "./export.js";
import { cleanNumbers, localDay } from "./model.js";
import { mergeItems } from "./library.js";
import { exportActivityLedger, replaceActivityLedger, validateActivityLedger, exportSessionLedger, replaceSessionLedger, validateSessionLedger } from "./journal.js";

export const BACKUP_TYPE = "slate-backup";

export async function buildBackup({ currentBoard = null } = {}) {
  const data = await exportEverything();
  if (currentBoard?.meta?.id && currentBoard.content) {
    const id = currentBoard.meta.id;
    const content = { ...currentBoard.content, id };
    const meta = {
      ...currentBoard.meta,
      elementCount: content.elements.filter((element) => !element.isDeleted).length,
      bytes: estimateBytes(content),
    };
    data.boards = [...data.boards.filter((board) => board.id !== id), meta];
    data.contents = [...data.contents.filter((row) => row.id !== id), content];
  }
  return {
    app: "slate",
    type: BACKUP_TYPE,
    schemaVersion: SCHEMA_VERSION,
    appBuild: APP_BUILD,
    exportedAt: new Date().toISOString(),
    boards: data.boards,
    contents: data.contents,
    settings: data.settings,
    journalActivity: exportActivityLedger(),
    journalSessions: exportSessionLedger(),
  };
}

export async function downloadBackup(options) {
  const payload = await buildBackup(options);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const filename = `slate-backup-${localDay()}.json`;
  const result = await shareOrDownload(blob, filename);
  return { filename, result, boards: payload.boards.length };
}

export class BackupError extends Error {}

/** Structure check before anything is written. */
export function validateBackup(payload) {
  if (!payload || typeof payload !== "object") throw new BackupError("That file is not a slate backup.");
  if (payload.type !== BACKUP_TYPE && payload.app !== "slate") {
    throw new BackupError("That file is not a slate backup.");
  }
  if (!Array.isArray(payload.boards) || !Array.isArray(payload.contents)) {
    throw new BackupError("That backup is missing its boards.");
  }
  // Checked before writing: one bad row would otherwise stop the restore with
  // an error that says nothing about the file.
  const hasId = (row) => row && typeof row === "object" && typeof row.id === "string" && row.id !== "";
  if (!payload.boards.every(hasId)) throw new BackupError("A board in that backup has no id.");
  if (!payload.contents.every(hasId)
    || payload.contents.some((row) => row.elements !== undefined && !Array.isArray(row.elements))) {
    throw new BackupError("A drawing in that backup is damaged.");
  }
  if (payload.journalActivity !== undefined) validateActivityLedger(payload.journalActivity);
  if (payload.journalSessions !== undefined) validateSessionLedger(payload.journalSessions);
  return true;
}

const sameDrawing = (a, b) => {
  const text = (row) => JSON.stringify([row?.elements || [], row?.appState?.viewBackgroundColor || null, Object.keys(row?.files || {}).sort()]);
  return text(a) === text(b);
};

/**
 * What a merge writes. Nothing drawn on this device is lost: where the same
 * board exists twice, the version here stays if it is newer and the one from
 * the backup is added next to it.
 */
export function planMerge(local, backup) {
  const localBoards = new Map(local.boards.map((board) => [board.id, board]));
  const localContents = new Map(local.contents.map((row) => [row.id, row]));
  const contents = new Map(backup.contents.map((row) => [row.id, row]));
  const out = { boards: [], contents: [], settings: [], copies: 0 };

  for (const board of backup.boards) {
    const content = contents.get(board.id);
    contents.delete(board.id);
    const here = localBoards.get(board.id);
    if (!here) {
      out.boards.push(board);
      if (content) out.contents.push(content);
      continue;
    }
    // A deletion in the backup never removes a board that exists here.
    if (board.deletedAt) continue;
    const hereContent = localContents.get(board.id);
    const same = !content || sameDrawing(hereContent, content);
    if (here.deletedAt || (board.updatedAt || 0) > (here.updatedAt || 0)) {
      out.boards.push(board);
      if (!same) {
        if (hereContent) out.contents.push({ ...hereContent, id: `${board.id}:prev` });
        out.contents.push(content);
      }
    } else if (!same) {
      // A fixed id, so restoring the same file twice does not add it twice.
      const id = `${board.id}-backup-${board.updatedAt || 0}`;
      const copy = localBoards.get(id);
      if (copy && !copy.deletedAt) continue;
      out.boards.push({ ...board, id, title: `${board.title || "Untitled"} (from backup)` });
      out.contents.push({ ...content, id });
      out.copies += 1;
    }
  }
  for (const row of contents.values()) {
    if (!localContents.has(row.id)) out.contents.push(row);
  }

  const localSettings = new Map(local.settings.map((row) => [row.key, row]));
  for (const row of backup.settings) {
    const here = localSettings.get(row.key);
    if (!here) out.settings.push(row);
    else if (row.key === "library" && Array.isArray(here.value) && Array.isArray(row.value)) {
      out.settings.push({ key: row.key, value: mergeItems(here.value, row.value) });
    }
  }
  return out;
}

/**
 * @param {string} text raw file contents
 * @param {{replace?:boolean, onBeforeMigrate?:Function}} options
 */
export async function restoreBackup(text, { replace = false, onBeforeMigrate } = {}) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new BackupError("That file is not valid JSON.");
  }
  validateBackup(payload);

  // A backup from a newer slate is refused outright rather than partly read.
  const found = readSchemaVersion(payload);
  if (found > SCHEMA_VERSION) throw new SchemaTooNewError(found, SCHEMA_VERSION);

  const { payload: upgraded } = await migrate(payload, onBeforeMigrate);
  const journalActivity = upgraded.journalActivity === undefined
    ? undefined
    : validateActivityLedger(upgraded.journalActivity);
  const journalSessions = upgraded.journalSessions === undefined
    ? undefined
    : validateSessionLedger(upgraded.journalSessions);

  const incoming = {
    boards: upgraded.boards,
    contents: upgraded.contents.map((row) => ({
      ...row,
      elements: (row.elements || []).filter((element) => element && typeof element === "object").map(cleanNumbers),
    })),
    // The canvas limit is measured per device and must not come from another one.
    settings: (upgraded.settings || []).filter((row) => typeof row?.key === "string" && row.key !== "canvasAreaLimit"),
  };
  const plan = replace ? incoming : planMerge(await exportEverything(), incoming);
  await importEverything(plan, { replace });
  if (journalActivity !== undefined) replaceActivityLedger(journalActivity, { merge: !replace });
  if (journalSessions !== undefined) replaceSessionLedger(journalSessions, { merge: !replace });

  return {
    boards: (upgraded.boards || []).filter((board) => !board.deletedAt).length,
    copies: plan.copies || 0,
    exportedAt: upgraded.exportedAt || null,
  };
}

export { SchemaTooNewError };
