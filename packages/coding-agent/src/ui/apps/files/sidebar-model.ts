/**
 * The file-explorer sidebar model (Narsil-style):
 *
 * - Scans the workspace directory tree (`readdirSync`, honouring `.gitignore`
 *   rules via `git check-ignore` / common build-dir pruning and never listing `.git`).
 * - Tracks every file-tool call in the main session AND spawned subagents:
 *     ▶ active  — being read/written/edited right now
 *     + created — created by a file tool in this session
 *     ~ changed — edited/overwritten by a file tool, or modified on disk since session start
 *     ○ read    — read/searched by a tool
 *     ✗ error   — last tool call on this file failed
 * - Auto-opens folders along the path to any touched file (unless manually shut),
 *   and propagates the highest-priority mark inside a folder onto collapsed folders.
 * - Lists files touched outside the workspace root under `ELSEWHERE` (latest first).
 * - Records a chronological operation log per file (timestamp, kind, +/- diff or
 *   preview lines, subagent badge, and transcript `UiNode` anchor) plus uncommitted
 *   `git diff` on demand for the File History modal (`Enter` on a file).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computed, type KeyEvent, type Signal, signal, type UiNode } from "@oh-my-pi/pi-tui";

/** Activity mark priority (higher wins when rolling up; `active` always wins while live). */
export type FileMark = "none" | "read" | "disk" | "changed" | "created" | "error" | "active";

export const MARK_RANK: Readonly<Record<FileMark, number>> = {
	none: 0,
	read: 1,
	disk: 2,
	changed: 3,
	created: 4,
	error: 5,
	active: 6,
};

export const MARK_GLYPH: Readonly<Record<FileMark, string>> = {
	none: " ",
	read: "○",
	disk: "~",
	changed: "~",
	created: "+",
	error: "✗",
	active: "▶",
};

export const MARK_TONE: Readonly<Record<FileMark, "dim" | "muted" | "warning" | "success" | "error" | "accent">> = {
	none: "dim",
	read: "muted",
	disk: "dim",
	changed: "warning",
	created: "success",
	error: "error",
	active: "accent",
};

/** One recorded tool operation on a file, shown in the File History modal. */
export interface FileOpRecord {
	readonly callId: string;
	readonly timestamp: number;
	readonly toolName: string;
	readonly kind: "read" | "created" | "edited" | "error";
	/** Optional subagent id when a spawned subagent performed this operation. */
	readonly agentId?: string;
	/** Summary suffix (`120 lines`, `1 replacement`, etc.). */
	readonly summary?: string;
	/** Diff / preview lines (`+ ...`, `- ...`, `  ...`). */
	readonly previewLines: readonly string[];
	/** Transcript block node in the main session to jump to on `Enter`. */
	readonly anchorNode?: UiNode;
}

/** One visible row in the sidebar explorer. */
export interface ExplorerRow {
	readonly key: string;
	readonly kind: "dir" | "file" | "section";
	/** Absolute resolved path (empty for section headers). */
	readonly absPath: string;
	/** Display name (`kv/`, `store.py`, `…/tmp/other.py`, or `ELSEWHERE`). */
	readonly name: string;
	readonly depth: number;
	readonly open?: boolean;
	readonly mark: FileMark;
	/** True when changed only on disk (renders dimmer `~` like Narsil). */
	readonly diskOnly?: boolean;
	/** Subagent currently active on this file, if any. */
	readonly activeAgent?: string;
	readonly elsewhere?: boolean;
	/** Latest transcript node anchor for quick jump. */
	readonly anchorNode?: UiNode;
}

/** Backwards-compatible summary entry. */
export interface FileEntry {
	readonly path: string;
	readonly mark: Exclude<FileMark, "none" | "disk">;
	readonly toolName: string;
	readonly order: number;
}

const READ_TOOLS: Readonly<Record<string, true>> = {
	read: true,
	read_file: true,
	grep: true,
	glob: true,
	find: true,
	lsp: true,
	ast_grep: true,
};

const WRITE_TOOLS: Readonly<Record<string, true>> = {
	write: true,
	write_file: true,
	edit: true,
	edit_file: true,
	ast_edit: true,
};

/** Common noisy directories pruned when outside git or before gitignore filtering. */
const PRUNED_DIRS: Readonly<Record<string, true>> = {
	".git": true,
	node_modules: true,
	target: true,
	dist: true,
	".next": true,
	".turbo": true,
	".venv": true,
	venv: true,
};

type ToolCategory = "read" | "write" | null;

function categorizeTool(toolName: string): ToolCategory {
	const lower = toolName.toLowerCase();
	if (READ_TOOLS[lower] === true) return "read";
	if (WRITE_TOOLS[lower] === true) return "write";
	return null;
}

/** Strip `:line-range` or `[path#TAG]` wrappers from omp `read`/`edit`/`write` args. */
export function cleanToolPath(raw: string): string {
	let s = raw.trim();
	if (s.startsWith("[") && s.includes("#") && s.endsWith("]")) {
		s = s.slice(1, s.lastIndexOf("#"));
	}
	// Internal URLs (agent://, proc://, omp://, pr://, http://) are not local files.
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return "";
	// Strip read line-range selectors (`foo.ts:10-20`, `foo.ts:raw`, `foo.db?q=...`)
	const q = s.indexOf("?");
	if (q > 0) s = s.slice(0, q);
	const colon = s.indexOf(":");
	if (colon > 0 && !/^[A-Za-z]:[\\/]/.test(s)) {
		s = s.slice(0, colon);
	}
	// Strip glob wildcards down to their parent folder/prefix; skip bare globs (`*.ts`).
	if (/[*?[\]{}]/.test(s)) return "";
	return s.trim();
}

/** Extract file paths from tool call args (`path`, `file_path`, `input` hashline patches). */
export function extractToolPaths(toolName: string, args: unknown): string[] {
	if (!args || typeof args !== "object") return [];
	const record = args as Record<string, unknown>;
	const out: string[] = [];
	const push = (val: unknown): void => {
		if (typeof val === "string") {
			for (const part of val.split(";")) {
				if (part.startsWith("!")) continue;
				const cleaned = cleanToolPath(part);
				if (cleaned) out.push(cleaned);
			}
		} else if (Array.isArray(val)) {
			for (const item of val) push(item);
		}
	};
	push(record.path);
	push(record.file_path);
	// omp's `edit` tool passes hashline patches in `input`: `[path/to/file.ts#ABCD]`
	if (toolName.toLowerCase() === "edit" && typeof record.input === "string") {
		const headerRe = /^\[([^\]#\r\n]+?)(?:#[0-9A-Fa-f]{4,8})?\]\s*$/gm;
		let match: RegExpExecArray | null;
		while ((match = headerRe.exec(record.input)) !== null) {
			const cleaned = cleanToolPath(match[1]!);
			if (cleaned) out.push(cleaned);
		}
	}
	return [...new Set(out)];
}

/** Build preview/diff lines from tool args (`write` content or `edit` hashline body). */
function buildOpPreview(
	toolName: string,
	args: unknown,
	absPath: string,
	beforeContent: string | undefined,
): { summary?: string; lines: string[] } {
	const lower = toolName.toLowerCase();
	if (!args || typeof args !== "object") return { lines: [] };
	const rec = args as Record<string, unknown>;

	if (lower === "write" || lower === "write_file") {
		const content = typeof rec.content === "string" ? rec.content : "";
		if (!content) return { lines: [] };
		const split = content.split("\n");
		const total = split.length;
		if (beforeContent === undefined) {
			const head = split.slice(0, 10).map(l => `+ ${l}`);
			if (total > 10) head.push(`+ … ${total - 10} more lines`);
			return { summary: `${total} ${total === 1 ? "line" : "lines"}`, lines: head };
		}
		return {
			summary: `${total} lines`,
			lines: simpleLineDiff(beforeContent, content, 12),
		};
	}

	if (lower === "edit" || lower === "edit_file" || lower === "ast_edit") {
		// If we captured beforeContent and the file exists on disk now, compute exact line diff!
		if (beforeContent !== undefined && existsSync(absPath)) {
			try {
				const afterContent = readFileSync(absPath, "utf8");
				const diff = simpleLineDiff(beforeContent, afterContent, 14);
				if (diff.length > 0) return { lines: diff };
			} catch {
				// fall through to patch extraction
			}
		}
		if (typeof rec.input === "string") {
			const lines = rec.input
				.split("\n")
				.filter(l => l.startsWith("+") || l.startsWith("PUT ") || l.startsWith("CUT "))
				.slice(0, 12);
			return { lines };
		}
		const oldStr = typeof rec.old_string === "string" ? rec.old_string : "";
		const newStr = typeof rec.new_string === "string" ? rec.new_string : "";
		if (oldStr || newStr) {
			return { lines: simpleLineDiff(oldStr, newStr, 12) };
		}
	}

	return { lines: [] };
}

/** Compact +/- diff hunk between `before` and `after` (capped to `maxLines`). */
function simpleLineDiff(before: string, after: string, maxLines: number): string[] {
	const a = before.split("\n");
	const b = after.split("\n");
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < a.length - prefix &&
		suffix < b.length - prefix &&
		a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
	) {
		suffix++;
	}
	const removed = a.slice(prefix, a.length - suffix);
	const added = b.slice(prefix, b.length - suffix);
	const out: string[] = [];
	if (prefix > 0) out.push(`  ${a[prefix - 1]}`);
	for (const line of removed.slice(0, Math.ceil(maxLines / 2))) out.push(`- ${line}`);
	if (removed.length > Math.ceil(maxLines / 2))
		out.push(`- … ${removed.length - Math.ceil(maxLines / 2)} more removed`);
	for (const line of added.slice(0, Math.ceil(maxLines / 2))) out.push(`+ ${line}`);
	if (added.length > Math.ceil(maxLines / 2)) out.push(`+ … ${added.length - Math.ceil(maxLines / 2)} more added`);
	return out.slice(0, maxLines + 2);
}

export function shortenHome(p: string): string {
	const home = os.homedir();
	if (p === home) return "~";
	if (p.startsWith(`${home}/`)) return `~/${p.slice(home.length + 1)}`;
	return p;
}

interface PendingCall {
	readonly toolName: string;
	readonly args: unknown;
	readonly paths: readonly string[];
	readonly rawPaths: readonly string[];
	readonly existedBefore: ReadonlyMap<string, boolean>;
	readonly beforeContent: ReadonlyMap<string, string>;
	readonly agentId?: string;
	anchorNode?: UiNode;
}

interface TrackedFile {
	absPath: string;
	rawPath: string;
	settledMark: Exclude<FileMark, "active">;
	activeCalls: Set<string>;
	activeAgents: Map<string, string>;
	toolName: string;
	order: number;
	anchorNode?: UiNode;
	ops: FileOpRecord[];
}

export interface FileHistoryView {
	readonly absPath: string;
	readonly displayPath: string;
	readonly ops: readonly FileOpRecord[];
	readonly uncommittedDiff: readonly string[];
	scroll: number;
	selectedOpIndex: number;
}

/** Shared state of the Narsil-style file explorer & activity sidebar. */
export class FileActivityModel {
	readonly #files = new Map<string, TrackedFile>();
	readonly #pending = new Map<string, PendingCall>();
	readonly #opened = new Set<string>();
	readonly #shut = new Set<string>();
	readonly #diskChanged = new Set<string>();
	readonly #gitIgnoredCache = new Map<string, ReadonlySet<string>>();

	#cwd: string = process.cwd();
	#sessionStartedAt: number = Date.now();
	#lastDiskScanAt = 0;
	#nextOrder = 0;

	readonly #version = signal(0);
	readonly #selectedIndex = signal(0);
	readonly #scrollTop = signal(0);
	readonly #focused = signal(false);
	readonly #historyModal: Signal<FileHistoryView | null> = signal(null);

	/** Callback invoked when the user presses Enter to jump to a transcript node. */
	onJumpToNode: ((node: UiNode, absPath: string) => void) | undefined;
	/** Callback invoked when Esc leaves the sidebar to return focus to the composer. */
	onRequestUnfocus: (() => void) | undefined;
	/** Callback invoked when a file history modal opens or closes. */
	onHistoryModalChange: ((view: FileHistoryView | null) => void) | undefined;

	get cwd(): string {
		return this.#cwd;
	}

	setCwd(cwd: string): void {
		const resolved = path.resolve(cwd);
		if (resolved === this.#cwd) return;
		this.#cwd = resolved;
		this.#gitIgnoredCache.clear();
		this.#lastDiskScanAt = 0;
		this.#bump();
	}

	readonly focused = (): boolean => this.#focused();
	setFocused(focused: boolean): void {
		if (this.#focused.peek() === focused) return;
		this.#focused.set(focused);
		this.#bump();
	}

	readonly selectedIndex = (): number => this.#selectedIndex();
	readonly scrollTop = (): number => this.#scrollTop();
	readonly historyModal = (): FileHistoryView | null => this.#historyModal();

	#bump(): void {
		this.#version.set(this.#version.peek() + 1);
	}

	/** Legacy flat summary of touched files (newest first). */
	readonly entries = computed((): FileEntry[] => {
		this.#version();
		const out: FileEntry[] = [];
		for (const f of this.#files.values()) {
			const mark =
				f.activeCalls.size > 0
					? "active"
					: f.settledMark === "none" || f.settledMark === "disk"
						? "read"
						: f.settledMark;
			out.push({
				path: f.rawPath,
				mark,
				toolName: f.toolName,
				order: f.order,
			});
		}
		out.sort((a, b) => b.order - a.order);
		return out;
	});

	/** Full Narsil-style explorer rows: workspace tree (auto-opened at touched paths) + ELSEWHERE. */
	readonly rows = computed((): ExplorerRow[] => {
		this.#version();
		this.#maybeScanDiskChanges();
		return this.#buildExplorerRows();
	});

	/** Attach a transcript `UiNode` anchor to a tool call (main session). */
	attachCallAnchor(callId: string, node: UiNode): void {
		const pending = this.#pending.get(callId);
		if (pending) pending.anchorNode = node;
		for (const file of this.#files.values()) {
			for (let i = 0; i < file.ops.length; i++) {
				if (file.ops[i]!.callId === callId) {
					file.ops[i] = { ...file.ops[i]!, anchorNode: node };
					file.anchorNode = node;
				}
			}
		}
	}

	/** Notify that a tool call (main agent or subagent) started executing. */
	notifyToolStarted(
		callId: string,
		toolName: string,
		args: unknown,
		options?: { readonly agentId?: string; readonly anchorNode?: UiNode },
	): void {
		// Bash commands may modify files on disk: invalidate disk scan timer on completion.
		if (toolName.toLowerCase() === "bash") {
			this.#pending.set(callId, {
				toolName,
				args,
				paths: [],
				rawPaths: [],
				existedBefore: new Map(),
				beforeContent: new Map(),
				agentId: options?.agentId,
				anchorNode: options?.anchorNode,
			});
			return;
		}
		const cat = categorizeTool(toolName);
		if (cat === null) return;
		const rawPaths = extractToolPaths(toolName, args);
		if (rawPaths.length === 0) return;

		const absPaths: string[] = [];
		const existedBefore = new Map<string, boolean>();
		const beforeContent = new Map<string, string>();

		for (const raw of rawPaths) {
			const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(this.#cwd, raw);
			try {
				if (existsSync(abs) && statSync(abs).isDirectory()) continue;
			} catch {
				// ignore stat errors
			}
			absPaths.push(abs);
			const exists = existsSync(abs);
			existedBefore.set(abs, exists);
			if (cat === "write" && exists) {
				try {
					const stat = statSync(abs);
					if (stat.isFile() && stat.size <= 256_000) {
						beforeContent.set(abs, readFileSync(abs, "utf8"));
					}
				} catch {
					// ignore unreadable binary/large files
				}
			}

			let tracked = this.#files.get(abs);
			if (!tracked) {
				tracked = {
					absPath: abs,
					rawPath: raw,
					settledMark: "none",
					activeCalls: new Set(),
					activeAgents: new Map(),
					toolName,
					order: this.#nextOrder++,
					anchorNode: options?.anchorNode,
					ops: [],
				};
				this.#files.set(abs, tracked);
			} else {
				tracked.toolName = toolName;
				tracked.order = this.#nextOrder++;
				if (options?.anchorNode) tracked.anchorNode = options.anchorNode;
			}
			tracked.activeCalls.add(callId);
			if (options?.agentId) tracked.activeAgents.set(callId, options.agentId);
		}

		if (absPaths.length === 0) return;
		this.#pending.set(callId, {
			toolName,
			args,
			paths: absPaths,
			rawPaths,
			existedBefore,
			beforeContent,
			agentId: options?.agentId,
			anchorNode: options?.anchorNode,
		});
		this.#bump();
	}

	/** Notify that a tool call completed. */
	notifyToolCompleted(
		callId: string,
		toolName: string,
		isError: boolean | undefined,
		options?: { readonly anchorNode?: UiNode },
	): void {
		const pending = this.#pending.get(callId);
		this.#pending.delete(callId);
		if (toolName.toLowerCase() === "bash") {
			this.#lastDiskScanAt = 0; // Force fresh disk-change scan after shell commands
			this.#bump();
			return;
		}
		if (!pending) return;
		const cat = categorizeTool(toolName);
		if (cat === null) return;
		const anchorNode = options?.anchorNode ?? pending.anchorNode;

		for (let i = 0; i < pending.paths.length; i++) {
			const abs = pending.paths[i]!;
			const tracked = this.#files.get(abs);
			if (!tracked) continue;
			tracked.activeCalls.delete(callId);
			tracked.activeAgents.delete(callId);
			if (anchorNode) tracked.anchorNode = anchorNode;

			if (isError) {
				if (tracked.settledMark === "none") tracked.settledMark = "error";
				else tracked.settledMark = "error";
				tracked.ops.unshift({
					callId,
					timestamp: Date.now(),
					toolName,
					kind: "error",
					agentId: pending.agentId,
					previewLines: [],
					anchorNode,
				});
				tracked.order = this.#nextOrder++;
				continue;
			}

			let nextMark: Exclude<FileMark, "active"> = "read";
			let opKind: FileOpRecord["kind"] = "read";
			if (cat === "write") {
				const existed = pending.existedBefore.get(abs) ?? true;
				// Like Narsil: a file created in this session stays `+` even if later edited!
				if (!existed || tracked.settledMark === "created") {
					nextMark = "created";
				} else {
					nextMark = "changed";
				}
				opKind = !existed && tracked.ops.every(o => o.kind !== "created") ? "created" : "edited";
			} else {
				// Keep higher-priority mark (e.g., created/changed stays +/~ after a re-read, just like Narsil!)
				nextMark =
					MARK_RANK[tracked.settledMark] > MARK_RANK.read && tracked.settledMark !== "error"
						? tracked.settledMark
						: "read";
				opKind = "read";
			}

			tracked.settledMark = nextMark;
			tracked.toolName = toolName;
			tracked.order = this.#nextOrder++;
			this.#gitIgnoredCache.clear();

			const preview =
				cat === "write"
					? buildOpPreview(toolName, pending.args, abs, pending.beforeContent.get(abs))
					: { lines: [] };
			tracked.ops.unshift({
				callId,
				timestamp: Date.now(),
				toolName,
				kind: opKind,
				agentId: pending.agentId,
				summary: preview.summary,
				previewLines: preview.lines,
				anchorNode,
			});
		}
		this.#bump();
	}

	/** Reset session state. */
	reset(cwd?: string): void {
		this.#files.clear();
		this.#pending.clear();
		this.#opened.clear();
		this.#shut.clear();
		this.#diskChanged.clear();
		this.#gitIgnoredCache.clear();
		if (cwd) this.#cwd = path.resolve(cwd);
		this.#sessionStartedAt = Date.now();
		this.#lastDiskScanAt = 0;
		this.#nextOrder = 0;
		this.#selectedIndex.set(0);
		this.#scrollTop.set(0);
		this.#historyModal.set(null);
		this.#bump();
	}

	/** Ensure the selected row stays visible within `viewportRows`. */
	ensureVisible(viewportRows: number): void {
		const list = this.rows();
		if (list.length === 0) return;
		const idx = Math.max(0, Math.min(this.#selectedIndex.peek(), list.length - 1));
		if (idx !== this.#selectedIndex.peek()) this.#selectedIndex.set(idx);
		let top = this.#scrollTop.peek();
		if (idx < top) top = idx;
		else if (idx >= top + viewportRows) top = idx - viewportRows + 1;
		top = Math.max(0, Math.min(top, Math.max(0, list.length - viewportRows)));
		if (top !== this.#scrollTop.peek()) this.#scrollTop.set(top);
	}

	/** Move selection to `index` (skipping section header rows). */
	selectRow(index: number, viewportRows = 20): void {
		const list = this.rows();
		if (list.length === 0) return;
		let target = Math.max(0, Math.min(index, list.length - 1));
		if (list[target]?.kind === "section") {
			target = target > this.#selectedIndex.peek() ? Math.min(list.length - 1, target + 1) : Math.max(0, target - 1);
		}
		this.#selectedIndex.set(target);
		this.ensureVisible(viewportRows);
		this.#bump();
	}

	/** Toggle a folder open/shut, or open the File History modal for a file. */
	activateSelected(): boolean {
		const list = this.rows();
		const row = list[this.#selectedIndex.peek()];
		if (!row) return false;
		if (row.kind === "dir") {
			if (row.open) {
				this.#shut.add(row.absPath);
				this.#opened.delete(row.absPath);
			} else {
				this.#opened.add(row.absPath);
				this.#shut.delete(row.absPath);
			}
			this.#bump();
			return true;
		}
		if (row.kind === "file") {
			this.openFileHistory(row.absPath);
			return true;
		}
		return false;
	}

	/** Open the Narsil-style File History & Diff modal for `absPath`. */
	openFileHistory(absPath: string): FileHistoryView {
		const tracked = this.#files.get(absPath);
		const ops = tracked?.ops ?? [];
		const rel = absPath.startsWith(`${this.#cwd}/`) ? path.relative(this.#cwd, absPath) : shortenHome(absPath);
		const uncommittedDiff = this.#readGitDiff(absPath);
		const view: FileHistoryView = {
			absPath,
			displayPath: shortenHome(absPath).length <= rel.length + 4 ? shortenHome(absPath) : rel,
			ops,
			uncommittedDiff,
			scroll: 0,
			selectedOpIndex: 0,
		};
		this.#historyModal.set(view);
		this.onHistoryModalChange?.(view);
		this.#bump();
		return view;
	}

	closeFileHistory(): void {
		if (!this.#historyModal.peek()) return;
		this.#historyModal.set(null);
		this.onHistoryModalChange?.(null);
		this.#bump();
	}

	/** Handle keyboard navigation when the sidebar (or its File History modal) holds focus. */
	handleKey(key: KeyEvent, viewportRows = 20): boolean {
		const modal = this.#historyModal.peek();
		if (modal) {
			if (key.id === "escape" || key.id === "q") {
				this.closeFileHistory();
				return true;
			}
			if (key.id === "down" || key.id === "j") {
				modal.scroll += 1;
				this.#bump();
				return true;
			}
			if (key.id === "up" || key.id === "k") {
				modal.scroll = Math.max(0, modal.scroll - 1);
				this.#bump();
				return true;
			}
			if (key.id === "pageDown") {
				modal.scroll += 10;
				this.#bump();
				return true;
			}
			if (key.id === "pageUp") {
				modal.scroll = Math.max(0, modal.scroll - 10);
				this.#bump();
				return true;
			}
			if (key.id === "enter") {
				const op = modal.ops.find(o => o.anchorNode !== undefined);
				this.closeFileHistory();
				if (op?.anchorNode) this.onJumpToNode?.(op.anchorNode, modal.absPath);
				return true;
			}
			return true;
		}

		const list = this.rows();
		switch (key.id) {
			case "escape":
				this.setFocused(false);
				this.onRequestUnfocus?.();
				return true;
			case "down":
			case "j":
				this.selectRow(this.#selectedIndex.peek() + 1, viewportRows);
				return true;
			case "up":
			case "k":
				this.selectRow(this.#selectedIndex.peek() - 1, viewportRows);
				return true;
			case "pageDown":
				this.selectRow(this.#selectedIndex.peek() + Math.max(1, viewportRows - 1), viewportRows);
				return true;
			case "pageUp":
				this.selectRow(this.#selectedIndex.peek() - Math.max(1, viewportRows - 1), viewportRows);
				return true;
			case "home":
				this.selectRow(0, viewportRows);
				return true;
			case "end":
				this.selectRow(Math.max(0, list.length - 1), viewportRows);
				return true;
			case "right":
			case "l": {
				const row = list[this.#selectedIndex.peek()];
				if (row?.kind === "dir" && !row.open) {
					this.#opened.add(row.absPath);
					this.#shut.delete(row.absPath);
					this.#bump();
				}
				return true;
			}
			case "left":
			case "h": {
				const row = list[this.#selectedIndex.peek()];
				if (row?.kind === "dir" && row.open) {
					this.#shut.add(row.absPath);
					this.#opened.delete(row.absPath);
					this.#bump();
				} else if (row && row.depth > 0) {
					const parentDir = path.dirname(row.absPath);
					const parentIdx = list.findIndex(r => r.absPath === parentDir);
					if (parentIdx >= 0) this.selectRow(parentIdx, viewportRows);
				}
				return true;
			}
			case "enter":
				return this.activateSelected();
			default:
				return false;
		}
	}

	#readGitDiff(absPath: string): string[] {
		try {
			const out = execFileSync("git", ["diff", "--no-color", "--unified=2", "--", absPath], {
				cwd: this.#cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 800,
			}).trim();
			if (!out) return [];
			const lines = out.split("\n");
			// Strip git diff header lines up to first `@@`
			const hunkAt = lines.findIndex(l => l.startsWith("@@"));
			return (hunkAt >= 0 ? lines.slice(hunkAt) : lines).slice(0, 40);
		} catch {
			return [];
		}
	}

	#maybeScanDiskChanges(): void {
		const now = Date.now();
		if (now - this.#lastDiskScanAt < 2500) return;
		this.#lastDiskScanAt = now;
		this.#diskChanged.clear();
		if (!existsSync(this.#cwd)) return;

		// Fast path inside git repos: `git status --porcelain` gives modified/untracked files honoring .gitignore
		try {
			const status = execFileSync("git", ["status", "--porcelain", "-uall"], {
				cwd: this.#cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 600,
			});
			let count = 0;
			for (const line of status.split("\n")) {
				if (line.length < 4) continue;
				const rel = line
					.slice(3)
					.trim()
					.replace(/^"(.*)"$/, "$1");
				const arrow = rel.indexOf(" -> ");
				const target = arrow >= 0 ? rel.slice(arrow + 4) : rel;
				const abs = path.resolve(this.#cwd, target);
				try {
					const st = statSync(abs);
					if (st.isFile() && st.mtimeMs >= this.#sessionStartedAt) {
						this.#diskChanged.add(abs);
						if (++count >= 250) break;
					}
				} catch {
					// deleted or unreadable
				}
			}
			return;
		} catch {
			// Not a git repo or git unavailable — shallow mtime walk (depth <= 3)
		}

		const walk = (dir: string, depth: number): void => {
			if (depth > 3 || this.#diskChanged.size >= 250) return;
			let items;
			try {
				items = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const ent of items) {
				if (PRUNED_DIRS[ent.name]) continue;
				const full = path.join(dir, ent.name);
				if (ent.isDirectory()) walk(full, depth + 1);
				else if (ent.isFile()) {
					try {
						if (statSync(full).mtimeMs >= this.#sessionStartedAt) this.#diskChanged.add(full);
					} catch {
						// ignore
					}
				}
			}
		};
		walk(this.#cwd, 0);
	}

	#ignoredInDir(dir: string, names: readonly string[]): ReadonlySet<string> {
		if (names.length === 0) return new Set();
		const cached = this.#gitIgnoredCache.get(dir);
		if (cached) return cached;
		const ignored = new Set<string>();
		try {
			const input = names.map(n => path.join(dir, n)).join("\n");
			const out = execFileSync("git", ["check-ignore", "--stdin"], {
				cwd: this.#cwd,
				input,
				encoding: "utf8",
				stdio: ["pipe", "pipe", "ignore"],
				timeout: 400,
			});
			for (const line of out.split("\n")) {
				if (line.trim()) ignored.add(path.resolve(this.#cwd, line.trim()));
			}
		} catch {
			// Exit code 1 means none ignored; or not a git repo
		}
		this.#gitIgnoredCache.set(dir, ignored);
		return ignored;
	}

	#listDir(dir: string): { absPath: string; name: string; isDir: boolean }[] {
		let dirents;
		try {
			dirents = readdirSync(dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const filtered = dirents.filter(d => d.name !== ".git" && !PRUNED_DIRS[d.name]);
		const ignored = this.#ignoredInDir(
			dir,
			filtered.map(d => d.name),
		);
		const out: { absPath: string; name: string; isDir: boolean }[] = [];
		for (const d of filtered) {
			const abs = path.join(dir, d.name);
			if (ignored.has(abs)) continue;
			let isDir = d.isDirectory();
			if (d.isSymbolicLink()) {
				try {
					isDir = statSync(abs).isDirectory();
				} catch {
					continue;
				}
			}
			out.push({ absPath: abs, name: d.name, isDir });
			if (out.length >= 300) break;
		}
		out.sort((a, b) => {
			if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
			return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
		});
		return out;
	}

	#buildExplorerRows(): ExplorerRow[] {
		const root = this.#cwd;
		const marks = new Map<string, FileMark>();
		const activeAgentByPath = new Map<string, string>();

		for (const [abs, f] of this.#files) {
			if (abs === root || abs.startsWith(`${root}${path.sep}`)) {
				marks.set(abs, f.activeCalls.size > 0 ? "active" : f.settledMark);
				const firstAgent = f.activeAgents.values().next().value;
				if (firstAgent) activeAgentByPath.set(abs, firstAgent);
			}
		}

		const quietDisk = this.#diskChanged.size > 40;
		for (const abs of this.#diskChanged) {
			if ((abs === root || abs.startsWith(`${root}${path.sep}`)) && !marks.has(abs)) {
				marks.set(abs, "disk");
			}
		}

		// Propagate marks up to ancestor folders & auto-open folders containing tool-touched files!
		const folderMark = new Map<string, FileMark>();
		const autoOpen = new Set<string>();
		for (const [abs, mark] of marks) {
			const byTool = this.#files.has(abs);
			let cur = path.dirname(abs);
			while (cur.startsWith(root) && cur !== root && cur !== path.dirname(cur)) {
				const prev = folderMark.get(cur) ?? "none";
				if (MARK_RANK[mark] > MARK_RANK[prev]) folderMark.set(cur, mark);
				if (byTool || !quietDisk) autoOpen.add(cur);
				cur = path.dirname(cur);
			}
		}

		const withTouched = (
			dir: string,
			listed: { absPath: string; name: string; isDir: boolean }[],
		): { absPath: string; name: string; isDir: boolean; listed: boolean }[] => {
			const all = listed.map(item => ({ ...item, listed: true }));
			const prefix = `${dir}${path.sep}`;
			for (const touchedPath of marks.keys()) {
				if (!touchedPath.startsWith(prefix)) continue;
				const rest = touchedPath.slice(prefix.length);
				const slash = rest.indexOf(path.sep);
				const firstName = slash >= 0 ? rest.slice(0, slash) : rest;
				if (!firstName) continue;
				const childAbs = path.join(dir, firstName);
				const isDir = slash >= 0;
				if (!all.some(e => e.absPath === childAbs)) {
					all.push({ absPath: childAbs, name: firstName, isDir, listed: false });
				}
			}
			all.sort((a, b) => {
				if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
				return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
			});
			return all;
		};

		const out: ExplorerRow[] = [];
		const walk = (dir: string, depth: number, listedParent: boolean): void => {
			if (out.length >= 1500) return;
			const base = listedParent ? this.#listDir(dir) : [];
			const children = withTouched(dir, base);
			for (const child of children) {
				if (out.length >= 1500) break;
				if (child.isDir) {
					const isOpen =
						!this.#shut.has(child.absPath) && (this.#opened.has(child.absPath) || autoOpen.has(child.absPath));
					const m = folderMark.get(child.absPath) ?? "none";
					out.push({
						key: `dir:${child.absPath}`,
						kind: "dir",
						absPath: child.absPath,
						name: `${child.name}/`,
						depth,
						open: isOpen,
						mark: m,
						diskOnly: m === "disk",
					});
					if (isOpen) walk(child.absPath, depth + 1, child.listed);
				} else {
					const m = marks.get(child.absPath) ?? "none";
					const tracked = this.#files.get(child.absPath);
					out.push({
						key: `file:${child.absPath}`,
						kind: "file",
						absPath: child.absPath,
						name: child.name,
						depth,
						mark: m,
						diskOnly: m === "disk",
						activeAgent: activeAgentByPath.get(child.absPath),
						anchorNode: tracked?.anchorNode,
					});
				}
			}
		};

		if (existsSync(root)) walk(root, 0, true);

		// ELSEWHERE: files touched outside workspace root, newest first
		const elsewhere: TrackedFile[] = [];
		for (const [abs, f] of this.#files) {
			if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) {
				elsewhere.push(f);
			}
		}
		if (elsewhere.length > 0) {
			elsewhere.sort((a, b) => b.order - a.order);
			out.push({
				key: "section:elsewhere",
				kind: "section",
				absPath: "",
				name: "ELSEWHERE",
				depth: 0,
				mark: "none",
				elsewhere: true,
			});
			for (const f of elsewhere) {
				const m = f.activeCalls.size > 0 ? "active" : f.settledMark;
				out.push({
					key: `elsewhere:${f.absPath}`,
					kind: "file",
					absPath: f.absPath,
					name: shortenHome(f.absPath),
					depth: 0,
					mark: m,
					elsewhere: true,
					activeAgent: f.activeAgents.values().next().value,
					anchorNode: f.anchorNode,
				});
			}
		}

		return out;
	}
}
