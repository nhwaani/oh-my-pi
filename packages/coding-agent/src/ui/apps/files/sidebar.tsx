/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Narsil-style file explorer sidebar & File History modal:
 *
 * - `FilesSidebar`: left-docked bordered workspace tree (`┌ files ──┐`) with
 *   auto-opened touched folders, live marks (`▶`, `+`, `~`, `○`, `✗`),
 *   `ELSEWHERE` external files, and contextual footer (`+new ~chg ○read ▶now`
 *   at rest, `↑↓ · enter open · esc` when focused).
 * - `FileHistoryModal`: centered bordered modal (`┌ ~/path/to/file.py ──┐`)
 *   opened on `Enter`, showing every timestamped `created` / `edited` (+/- diff) /
 *   `read` step newest-first plus `NOT YET COMMITTED` git diff, with `Enter`
 *   jumping to that step in the conversation.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { type FileActivityModel, type FileHistoryView, type FileMark, MARK_GLYPH, MARK_TONE } from "./sidebar-model";

export const STATUS_MARK: Record<Exclude<FileMark, "none" | "disk">, string> = {
	read: MARK_GLYPH.read,
	changed: MARK_GLYPH.changed,
	created: MARK_GLYPH.created,
	active: MARK_GLYPH.active,
	error: MARK_GLYPH.error,
};

export const STATUS_TONE: Record<Exclude<FileMark, "none" | "disk">, string> = {
	read: MARK_TONE.read,
	changed: MARK_TONE.changed,
	created: MARK_TONE.created,
	active: MARK_TONE.active,
	error: MARK_TONE.error,
};

export interface FilesSidebarProps {
	readonly model: FileActivityModel;
}

/** Left-side workspace explorer & file-activity panel. */
export function FilesSidebar(props: FilesSidebarProps): JSXNode {
	return <col role="omp.app.files.side" key="files-sidebar" term={{ fileModel: props.model }} />;
}

export interface FileHistoryModalProps {
	readonly model: FileActivityModel;
	readonly view: FileHistoryView;
}

/** Centered overlay window showing what the session did to one file + uncommitted git diff. */
export function FileHistoryModal(props: FileHistoryModalProps): JSXNode {
	return (
		<overlay
			key="file-history-modal"
			size="lg"
			modal
			role="omp.app.files.history"
			term={{ fileModel: props.model, historyView: props.view, width: 88 }}
		/>
	);
}
