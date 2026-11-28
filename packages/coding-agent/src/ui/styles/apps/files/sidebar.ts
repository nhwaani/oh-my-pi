/**
 * `omp.app.files.side`: the file-activity sidebar. A fixed column alongside the
 * transcript that lists every file path a tool call has touched, each with an
 * activity mark (○ read, ~ changed, + created, ▶ active, ✗ error).
 *
 * The painter reads the model from the node's `term.fileModel` prop (set by
 * the JSX component) and renders the entire column from scratch, exactly as
 * the git side bar does.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { padTo, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { STATUS_MARK, STATUS_TONE } from "../../../apps/files/sidebar";
import type { FileActivityModel } from "../../../apps/files/sidebar-model";

/** The width of the sidebar column in cells. */
export const SIDEBAR_WIDTH = 28;

/** Mark column width (1 mark + 1 space). */
const MARK_COL = 2;

/** Truncate a file path from the right, keeping the file name when possible. */
function fitPath(path: string, width: number): string {
	if (path.length <= width) return path;
	const slash = path.lastIndexOf("/");
	if (slash >= 0) {
		const base = path.slice(slash + 1);
		if (base.length + 2 <= width) return `…/${base}`;
	}
	return `…${path.slice(path.length - width + 1)}`;
}

/** The header row: "Files" label and count. */
function headerRow(theme: Theme, count: number, width: number): string {
	const label = theme.style("strong", "Files");
	const counter = theme.fg(count > 0 ? "accent" : "dim", visibleWidth(label) + 3 >= width ? "" : String(count));
	return padTo(`${label} ${counter}`, width);
}

/** A file row as a styled terminal line. */
function fileRow(theme: Theme, entry: { readonly path: string; readonly mark: string }, width: number): string {
	const markKey = entry.mark as keyof typeof STATUS_MARK;
	const mark = STATUS_MARK[markKey] ?? "○";
	const tone = STATUS_TONE[markKey] ?? "muted";
	const pathWidth = Math.max(1, width - MARK_COL);
	const path = fitPath(entry.path, pathWidth);
	const styled = `${theme.fg(tone, mark)} ${theme.fg("text", path)}`;
	return truncate(styled, width, theme.symbols.ellipsis);
}

defineRolePainter("col", "omp.app.files.side", (node: UiNode, cx) => {
	const props = node.props();
	const model: FileActivityModel | undefined =
		typeof props === "object" && props !== null && "term" in props
			? (props.term as { fileModel?: FileActivityModel } | undefined)?.fileModel
			: undefined;
	if (!model) return { rows: [] };
	const theme = cx.theme;
	const height = cx.height ?? 24;
	const width = Math.min(SIDEBAR_WIDTH, cx.width);
	const entries = model.entries();
	const rows: string[] = [];

	// Header
	if (entries.length > 0 || height > 1) {
		rows.push(headerRow(theme, entries.length, width));
	}

	// File rows
	if (entries.length === 0) {
		rows.push(theme.fg("dim", padTo("No activity yet", width)));
	} else {
		for (const entry of entries) {
			rows.push(fileRow(theme, entry, width));
		}
	}

	while (rows.length < height) rows.push("");
	return { rows: rows.slice(0, height) };
});
