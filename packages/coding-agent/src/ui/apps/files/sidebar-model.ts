/**
 * The file-activity sidebar model: observes tool calls flowing through the
 * event controller, extracts file paths from tool args (`path`/`file_path`),
 * and tracks each file's activity mark:
 *
 *   ○ read     — the file was read (`read`/`grep`/`glob`/`find`/`lsp`/`ast_grep`)
 *   ~ changed  — the file was written/edited and existed before the write
 *   + created  — the file was written/edited and did not exist before the write
 *   ▶ active   — a file-touching tool is running on it right now
 *   ✗ error    — the tool call errored
 *
 * Hooks into {@link FileActivityModel.notifyToolStarted} and
 * {@link FileActivityModel.notifyToolCompleted} from the event controller
 * (every tool execution, including grouped reads, flows through there).
 */
import { computed, signal, type Signal } from "@oh-my-pi/pi-tui";

/** Extract file paths from a tool call's arguments.
 * Supports both `{ path: "..." }` and `{ path: ["...", "..."] }` forms.
 */
function extractPaths(args: unknown): string[] {
	if (!args || typeof args !== "object") return [];
	const record = args as Record<string, unknown>;
	const paths: string[] = [];

	for (const field of ["path", "file_path"] as const) {
		const value = record[field];
		if (typeof value === "string" && value.length > 0) {
			paths.push(value);
		} else if (Array.isArray(value)) {
			for (const item of value) {
				if (typeof item === "string" && item.length > 0) paths.push(item);
			}
		}
	}
	return paths;
}

/** Tools that only read files. */
const READ_TOOLS: Record<string, true> = { read: true, grep: true, glob: true, find: true, lsp: true, ast_grep: true };
/** Tools that write/edit files. */
const WRITE_TOOLS: Record<string, true> = { write: true, edit: true, ast_edit: true };

type FileToolKind = "read" | "write" | null;

function fileToolKind(toolName: string): FileToolKind {
	const name = toolName.toLowerCase();
	if (READ_TOOLS[name] === true) return "read";
	if (WRITE_TOOLS[name] === true) return "write";
	return null;
}

/** The activity mark of a file path. */
export type FileMark = "read" | "changed" | "created" | "active" | "error";

/** One file entry in the sidebar. */
export interface FileEntry {
	/** The file path as it appeared in the tool call. */
	readonly path: string;
	/** Current activity mark. */
	readonly mark: FileMark;
	/** The tool name that last acted on this file. */
	readonly toolName: string;
	/** Sort key: most recent activity first (monotonic counter). */
	readonly order: number;
}

interface Entry {
	path: string;
	mark: Signal<FileMark>;
	toolName: Signal<string>;
	order: number;
	/** Whether the file did not exist when the current write-type call started. */
	isNew?: boolean;
}

/** Shared state of the file-activity sidebar. */
export class FileActivityModel {
	/** Entries keyed by path. */
	readonly #entries = new Map<string, Entry>();

	#nextOrder = 0;

	/**
	 * A signal that bumps every time the entry set changes, so computed
	 * consumers re-evaluate.
	 */
	readonly #version = signal(0);

	/** Tool call ids → args cached at start time, consumed on completion. */
	readonly #pendingCallArgs = new Map<string, unknown>();

	/** Tracks paths ever seen — a write to a never-seen path is "created". */
	readonly #everSeen = new Set<string>();

	/** Sorted entries (newest activity first). Exported to the sidebar component. */
	readonly entries = computed((): FileEntry[] => {
		this.#version(); // subscribe
		const all: FileEntry[] = [];
		for (const entry of this.#entries.values()) {
			all.push({
				path: entry.path,
				mark: entry.mark(),
				toolName: entry.toolName(),
				order: entry.order,
			});
		}
		all.sort((a, b) => b.order - a.order);
		return all;
	});

	/**
	 * Notify the model that a tool call execution is starting.
	 * Marks the files it touches active (▶) and records whether a write-type
	 * file did not exist yet (for the + created mark).
	 *
	 * @param callId — the tool call id (used to retrieve args on completion)
	 * @param toolName — the canonical tool name (e.g. "read", "write")
	 * @param args — the tool arguments as a record
	 */
	notifyToolStarted(callId: string, toolName: string, args: unknown): void {
		const kind = fileToolKind(toolName);
		if (kind === null) return;
		this.#pendingCallArgs.set(callId, args);
		for (const filePath of extractPaths(args)) {
			const isNew = kind === "write" && !this.#everSeen.has(filePath);
			this.#everSeen.add(filePath);
			this.#ensureEntry(filePath, toolName, "active", isNew);
		}
		this.#version.set(this.#version.peek() + 1);
	}

	/**
	 * Notify the model that a tool call completed (with or without error).
	 * Marks each touched file by the tool's kind: read → ○, write → ~/+
	 * (or ✗ on error).
	 *
	 * @param callId — the tool call id (matched with the one from notifyToolStarted)
	 * @param toolName — the canonical tool name (e.g. "read", "edit")
	 * @param isError — whether the tool execution ended with an error (or cancellation).
	 */
	notifyToolCompleted(callId: string, toolName: string, isError: boolean | undefined): void {
		const args = this.#pendingCallArgs.get(callId);
		this.#pendingCallArgs.delete(callId);
		if (args === undefined) return;
		const kind = fileToolKind(toolName);
		if (kind === null) return;
		for (const filePath of extractPaths(args)) {
			const entry = this.#entries.get(filePath);
			if (!entry) continue;
			if (isError) {
				entry.mark.set("error");
				entry.toolName.set(toolName);
				entry.order = this.#nextOrder++;
				continue;
			}
			if (kind === "read") {
				entry.mark.set("read");
			} else if (kind === "write") {
				entry.mark.set(entry.isNew ? "created" : "changed");
			}
			entry.toolName.set(toolName);
			entry.order = this.#nextOrder++;
			entry.isNew = undefined;
		}
		this.#version.set(this.#version.peek() + 1);
	}

	/** Get or create an entry, updating its mark, tool name and is-new flag. */
	#ensureEntry(filePath: string, toolName: string, mark: FileMark, isNew?: boolean): void {
		let entry = this.#entries.get(filePath);
		if (!entry) {
			entry = {
				path: filePath,
				mark: signal(mark),
				toolName: signal(toolName),
				order: this.#nextOrder++,
				isNew,
			};
			this.#entries.set(filePath, entry);
		} else {
			entry.mark.set(mark);
			entry.toolName.set(toolName);
			entry.order = this.#nextOrder++;
			if (isNew !== undefined) entry.isNew = isNew;
		}
	}

	/** Reset the model (clear all entries). */
	reset(): void {
		this.#entries.clear();
		this.#nextOrder = 0;
		this.#version.set(this.#version.peek() + 1);
	}
}
