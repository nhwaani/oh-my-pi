/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The file-activity sidebar: a fixed ~28×height column on the right side of
 * the transcript that tracks file paths touched by tool calls, showing an
 * activity mark per file.
 *
 * ┌ Mark key ─────┐
 * │  ○ read       │
 * │  ~ changed    │
 * │  + created    │
 * │  ▶ active     │
 * │  ✗ error      │
 * └───────────────┘
 *
 * The list shows the most-recently-touched file first and truncates paths to
 * fit the sidebar width.
 */
import { computed, type JSXNode } from "@oh-my-pi/pi-tui";
import type { FileActivityModel, FileEntry, FileMark } from "./sidebar-model";

/** The mark character for each file activity. */
export const STATUS_MARK: Record<FileMark, string> = {
	read: "○",
	changed: "~",
	created: "+",
	active: "▶",
	error: "✗",
};

/** Tone label for each activity mark. */
export const STATUS_TONE: Record<FileMark, string> = {
	read: "muted",
	changed: "warning",
	created: "success",
	active: "accent",
	error: "error",
};

/** Truncate `path` to `max` cells from the right (file name kept). */
function truncatePath(path: string, max: number): string {
	if (path.length <= max) return path;
	const slash = path.lastIndexOf("/");
	if (slash >= 0) {
		const base = path.slice(slash + 1);
		if (base.length + 2 <= max) return `…/${base}`;
	}
	return `…${path.slice(path.length - max + 1)}`;
}

/** Properties of the {@link FilesSidebar} component. */
export interface FilesSidebarProps {
	readonly model: FileActivityModel;
}

/** The file-activity sidebar component. */
export function FilesSidebar(props: FilesSidebarProps): JSXNode {
	const entries = computed(() => props.model.entries());

	return (
		<col role="omp.app.files.side" key="files-sidebar" term={{ fileModel: props.model }}>
			{() => {
				const list = entries();
				return list.length === 0 ? (
					<text key="empty" spans={[{ s: "muted", t: "No file activity yet" }]} />
				) : (
					list.map(entry => <FileRow entry={entry} />)
				);
			}}
		</col>
	);
}

/** A single file row in the sidebar. */
function FileRow(props: { readonly entry: FileEntry }): JSXNode {
	const entry = props.entry;
	const mark = STATUS_MARK[entry.mark];
	const tone = STATUS_TONE[entry.mark];
	const path = truncatePath(entry.path, 24);
	return (
		<row key={`file:${entry.path}`} gap="xs" align="center" role={() => `omp.app.files.row.${entry.mark}`}>
			<text role={`omp.app.files.mark.${entry.mark}`} spans={[{ s: `${tone}`, t: mark }]} />
			<text spans={[{ s: "mono", t: path }]} truncate="end" />
		</row>
	);
}
