/**
 * Tree entry helpers bridged onto {@link FileActivityModel}.
 */
import type { FileEntry as ModelEntry, FileMark } from "./sidebar-model";

export type FileEntry =
	| {
			readonly kind: "dir";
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
			readonly depth?: number;
	  };

export function fileKey(entry: ModelEntry): string {
	return `file:${entry.path}`;
}

interface Folder {
	name: string;
	folders: Map<string, Folder>;
	files: FileEntry[];
}

export function pathEntries(entries: readonly ModelEntry[]): FileEntry[] {
	return entries.map(e => ({
		kind: "file" as const,
		key: fileKey(e),
		path: e.path,
		name: e.path.split("/").pop() ?? e.path,
		mark: e.mark,
	}));
}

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
			const p = `${prefix}${child.name}`;
			const isCollapsed = collapsed.has(p);
			out.push({ kind: "dir", key: p, name: child.name, depth, collapsed: isCollapsed });
			if (!isCollapsed) walk(child, `${p}/`, depth + 1);
		}
		for (const file of folder.files) out.push(file);
	};
	walk(root, "", 0);
	return out;
}
