/**
 * File-activity sidebar tree types: a nested file tree with activity marks.
 *
 * {@link treeEntries} builds the sorted, collapsible tree from a flat list of
 * model {@link import("./sidebar-model").FileEntry} records; single-child
 * folder chains collapse into one row (`deep/nested/`).
 */
import type { FileEntry as ModelEntry, FileMark } from "./sidebar-model";

// ── Tree entry types ─────────────────────────────────────────────────────────

/** A row in the file-activity sidebar: a folder or a file. */
export type FileEntry =
	| {
			readonly kind: "dir";
			/** `<folder path>`; the fold state and selection identity. */
			readonly key: string;
			readonly name: string;
			readonly depth: number;
			readonly collapsed: boolean;
	  }
	| {
			readonly kind: "file";
			readonly key: string;
			readonly path: string;
			readonly name: string;
			readonly mark: FileMark;
			/** Tree depth; absent in the flat path view. */
			readonly depth?: number;
	  };

/** Selection identity of a file row. */
export function fileKey(entry: ModelEntry): string {
	return `file:${entry.path}`;
}

interface Folder {
	name: string;
	folders: Map<string, Folder>;
	files: FileEntry[];
}

/** Rows of `files` in the flat path view (input order, newest first). */
export function pathEntries(entries: readonly ModelEntry[]): FileEntry[] {
	return entries.map(e => ({
		kind: "file" as const,
		key: fileKey(e),
		path: e.path,
		name: e.path.split("/").pop() ?? e.path,
		mark: e.mark,
	}));
}

/**
 * Rows of `entries` as a folder tree: folders first (by name), then files
 * in input order; a folder holding only one folder merges with it; children of
 * folders in `collapsed` are hidden.
 */
export function treeEntries(entries: readonly ModelEntry[], collapsed: ReadonlySet<string>): FileEntry[] {
	const root: Folder = { name: "", folders: new Map(), files: [] };
	for (const e of entries) {
		const parts = e.path.split("/");
		let folder = root;
		for (let i = 0; i < parts.length - 1; i++) {
			const part = parts[i]!;
			let next = folder.folders.get(part);
			if (!next) {
				next = { name: part, folders: new Map(), files: [] };
				folder.folders.set(part, next);
			}
			folder = next;
		}
		folder.files.push({
			kind: "file",
			key: fileKey(e),
			path: e.path,
			name: parts.at(-1)!,
			mark: e.mark,
		});
	}
	const out: FileEntry[] = [];
	const walk = (folder: Folder, prefix: string, depth: number): void => {
		const children = [...folder.folders.values()].map(child => {
			let merged = child;
			while (merged.files.length === 0 && merged.folders.size === 1) {
				const only = merged.folders.values().next().value!;
				merged = {
					name: `${merged.name}/${only.name}`,
					folders: only.folders,
					files: only.files,
				};
			}
			return merged;
		});
		children.sort((left, right) => left.name.localeCompare(right.name));
		for (const child of children) {
			const path = `${prefix}${child.name}`;
			const key = path;
			const isCollapsed = collapsed.has(key);
			out.push({ kind: "dir", key, name: child.name, depth, collapsed: isCollapsed });
			if (!isCollapsed) walk(child, `${path}/`, depth + 1);
		}
		for (const file of folder.files) out.push(file);
	};
	walk(root, "", 0);
	return out;
}
