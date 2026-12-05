/**
 * Phase 1H / H3: size ceilings. Everything is held in memory (the file's bytes in the
 * worker, MuPDF's parsed structures, rendered tiles), so a file or a set of files that
 * is too large is refused with a message instead of taking the tab down.
 */

/** Largest single file that is opened or merged */
export const MAX_FILE_BYTES = 200 * 1024 * 1024;

/** Largest sum of the files open in one session (the opened file plus merged files) */
export const MAX_SESSION_BYTES = 400 * 1024 * 1024;
