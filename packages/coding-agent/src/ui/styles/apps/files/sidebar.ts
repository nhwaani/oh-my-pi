/**
 * Terminal painters and interactive widgets for the Narsil-style file explorer:
 *
 * - `omp.app.files.side`:
 *     ┌ files ──────────────────────┐
 *     │ ~/project                   │
 *     │ ▾ src/                      │
 *     │   + server.py               │
 *     │   ~ store.py                │
 *     │   ○ __init__.py             │
 *     │ ▸ tests/                    │
 *     │ ○ README.md                 │
 *     │                             │
 *     │ ELSEWHERE                   │
 *     │ ○ ~/other/ref.py            │
 *     └ +new ~chg ○read ▶now ───────┘  (or `└ ↑↓ · enter open · esc ──┘` when focused)
 *
 * - `omp.app.files.history`:
 *     ┌ ~/project/src/store.py ───────────────────────────────────────────────┐
 *     │  01:29:35  edited                                                     │
 *     │    - old line                                                         │
 *     │    + new line                                                         │
 *     │  01:28:55  created, 42 lines                                          │
 *     │  NOT YET COMMITTED                                                    │
 *     │    @@ -1,4 +1,8 @@ ...                                                │
 *     └ ↑↓ scroll · enter go to conversation · esc close ─────────────────────┘
 */
import type { KeyEvent, UiNode } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/index";
import { defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, spaces, truncate, truncateStart, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import {
	type ExplorerRow,
	type FileActivityModel,
	type FileHistoryView,
	type FileMark,
	MARK_GLYPH,
	MARK_TONE,
	shortenHome,
} from "../../../apps/files/sidebar-model";
import { activityFrame, termOf } from "../../panels/common";
import { selectedRow } from "../../apps/git/colors";

/** Default sidebar width; responsive callers clamp between 24 and 38 columns. */
export const SIDEBAR_WIDTH = 32;

export function computeSidebarWidth(totalColumns: number): number {
	if (totalColumns < 68) return 0;
	return Math.max(24, Math.min(36, Math.floor(totalColumns * 0.26)));
}

interface FilesTermProps {
	readonly fileModel?: FileActivityModel;
	readonly historyView?: FileHistoryView;
}

function topFrame(theme: Theme, title: string, width: number, focused: boolean): string {
	const bTone = focused ? "accent" : "borderMuted";
	const tl = theme.fg(bTone, "┌─");
	const tr = theme.fg(bTone, "┐");
	const styledTitle = focused
		? theme.fg("accent", theme.style("strong", ` ${title} `))
		: theme.fg("muted", ` ${title} `);
	const used = 2 + visibleWidth(styledTitle) + 1;
	const fill = Math.max(0, width - used);
	return `${tl}${styledTitle}${theme.fg(bTone, "─".repeat(fill))}${tr}`;
}

function bottomFrame(theme: Theme, content: string, rawWidth: number, width: number, focused: boolean): string {
	const bTone = focused ? "accent" : "borderMuted";
	const bl = theme.fg(bTone, "└─");
	const br = theme.fg(bTone, "┘");
	const used = 2 + rawWidth + 1;
	if (used > width) {
		const inner = Math.max(0, width - 3);
		return `${bl}${truncate(content, inner, "…", true)}${br}`;
	}
	const fill = Math.max(0, width - used);
	return `${bl}${content}${theme.fg(bTone, "─".repeat(fill))}${br}`;
}

function framedRow(theme: Theme, inner: string, innerWidth: number, focused: boolean, selected = false): string {
	const bTone = focused ? "accent" : "borderMuted";
	const v = theme.fg(bTone, "│");
	const padded = padTo(inner, innerWidth);
	const body = selected ? selectedRow(theme, padded) : padded;
	return `${v}${body}${v}`;
}

function legendFooter(theme: Theme, innerWidth: number, focused: boolean): { styled: string; width: number } {
	if (focused) {
		const raw = " ↑↓ · enter open · esc ";
		if (raw.length <= innerWidth) {
			return { styled: theme.fg("accent", raw), width: raw.length };
		}
		const short = " ↑↓ enter esc ";
		return { styled: theme.fg("accent", short), width: short.length };
	}
	const fullRaw = " + new  ~ chg  ○ read  ▶ now ";
	if (fullRaw.length <= innerWidth) {
		const styled =
			` ${theme.fg("success", "+")}${theme.fg("dim", " new")}  ` +
			`${theme.fg("warning", "~")}${theme.fg("dim", " chg")}  ` +
			`${theme.fg("muted", "○")}${theme.fg("dim", " read")}  ` +
			`${theme.fg("accent", "▶")}${theme.fg("dim", " now")} `;
		return { styled, width: fullRaw.length };
	}
	const compactRaw = " +new ~chg ○rd ▶now ";
	const styled =
		` ${theme.fg("success", "+")}${theme.fg("dim", "new")} ` +
		`${theme.fg("warning", "~")}${theme.fg("dim", "chg")} ` +
		`${theme.fg("muted", "○")}${theme.fg("dim", "rd")} ` +
		`${theme.fg("accent", "▶")}${theme.fg("dim", "now")} `;
	return { styled, width: compactRaw.length };
}

function markCell(theme: Theme, cx: PaintContext, mark: FileMark, diskOnly?: boolean): string {
	if (mark === "none") return " ";
	if (mark === "active") {
		const spin = activityFrame(cx);
		return theme.fg("accent", spin || "▶");
	}
	const glyph = MARK_GLYPH[mark];
	const tone = diskOnly ? "dim" : MARK_TONE[mark];
	return theme.fg(tone, glyph);
}

function nameTone(row: ExplorerRow): "text" | "muted" | "dim" | "warning" | "success" | "error" | "accent" {
	if (row.mark === "active") return "accent";
	if (row.mark === "created") return "success";
	if (row.mark === "changed") return "warning";
	if (row.mark === "error") return "error";
	if (row.elsewhere) return "muted";
	if (row.kind === "dir") return row.mark !== "none" ? MARK_TONE[row.mark] : "text";
	return row.mark === "read" ? "muted" : "text";
}

function renderExplorerRow(theme: Theme, cx: PaintContext, row: ExplorerRow, innerWidth: number): string {
	if (row.kind === "section") {
		return ` ${theme.fg("dim", theme.style("strong", truncate(row.name, Math.max(1, innerWidth - 1))))}`;
	}

	const indent = spaces(Math.min(row.depth * 2, Math.floor(innerWidth / 2)));
	if (row.kind === "dir") {
		const chevron = theme.fg("dim", row.open ? "▾ " : "▸ ");
		// Collapsed folder shows highest mark inside it; open folder keeps clean chevron
		const badge = !row.open && row.mark !== "none" ? `${markCell(theme, cx, row.mark, row.diskOnly)} ` : "";
		const prefixWidth = visibleWidth(indent) + 2 + (badge ? 2 : 0);
		const budget = Math.max(1, innerWidth - 1 - prefixWidth);
		const label = truncate(row.name, budget);
		return ` ${indent}${chevron}${badge}${theme.fg(nameTone(row), label)}`;
	}

	const m = markCell(theme, cx, row.mark, row.diskOnly);
	const agentSuffix = row.activeAgent ? ` · ${row.activeAgent}` : "";
	const prefixWidth = visibleWidth(indent) + 2;
	const budget = Math.max(1, innerWidth - 1 - prefixWidth - agentSuffix.length);
	const fitName = row.elsewhere ? truncateStart(row.name, budget) : truncate(row.name, budget);
	const agentSpan = agentSuffix ? theme.fg("accent", agentSuffix) : "";
	return ` ${indent}${m} ${theme.fg(nameTone(row), fitName)}${agentSpan}`;
}

function formatClock(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

defineRolePainter("col", "omp.app.files.side", (node: UiNode, cx) => {
	const model = termOf<FilesTermProps>(node).fileModel;
	if (!model) return { rows: [] };

	const theme = cx.theme;
	const width = Math.max(16, cx.width);
	const height = Math.max(6, cx.height ?? 24);
	const innerWidth = Math.max(10, width - 2);
	const focused = cx.focused(node) || model.focused();

	const entries = model.rows();
	const bodyCapacity = Math.max(1, height - 3); // top border + cwd row + bottom border
	model.ensureVisible(bodyCapacity);

	const rows: string[] = [];
	const hits: Hit[] = [];

	// Row 0: ┌─ files ──────────────┐
	rows.push(topFrame(theme, "files", width, focused));

	// Row 1: │ ~/workspace          │
	const cwdLabel = truncateStart(shortenHome(model.cwd), Math.max(1, innerWidth - 2));
	rows.push(framedRow(theme, ` ${theme.fg("dim", cwdLabel)}`, innerWidth, focused));

	const selectedIdx = model.selectedIndex();
	const scrollTop = model.scrollTop();

	if (entries.length === 0) {
		rows.push(framedRow(theme, ` ${theme.fg("dim", "(empty)")}`, innerWidth, focused));
	} else {
		const slice = entries.slice(scrollTop, scrollTop + bodyCapacity);
		for (let i = 0; i < slice.length; i++) {
			const rowIdx = scrollTop + i;
			const entry = slice[i]!;
			const isSelected = focused && rowIdx === selectedIdx && entry.kind !== "section";
			//Insert blank row before ELSEWHERE if room permits
			if (entry.kind === "section" && rows.length < height - 2) {
				rows.push(framedRow(theme, "", innerWidth, focused));
			}
			if (rows.length >= height - 1) break;
			const rendered = renderExplorerRow(theme, cx, entry, innerWidth);
			const screenRow = rows.length;
			rows.push(framedRow(theme, rendered, innerWidth, focused, isSelected));
			if (entry.kind !== "section") {
				hits.push({
					node,
					row: screenRow,
					col: 1,
					width: innerWidth,
					height: 1,
					item: String(rowIdx),
				});
			}
		}
	}

	while (rows.length < height - 1) {
		rows.push(framedRow(theme, "", innerWidth, focused));
	}

	// Bottom frame with legend or navigation hints
	const footer = legendFooter(theme, innerWidth - 1, focused);
	rows.push(bottomFrame(theme, footer.styled, footer.width, width, focused));

	return { rows: rows.slice(0, height), hits };
});

defineRoleWidget("col", "omp.app.files.side", {
	key(node: UiNode, key: KeyEvent, cx): boolean {
		const model = termOf<FilesTermProps>(node).fileModel;
		if (!model) return false;
		return model.handleKey(key, Math.max(4, cx.pageRows - 3));
	},
	mouse(node: UiNode, mouse: MouseEvent, _local, cx, hit?: Hit): boolean {
		const model = termOf<FilesTermProps>(node).fileModel;
		if (!model) return false;
		if (mouse.button === "wheel-up" && mouse.action === "press") {
			model.selectRow(model.selectedIndex() - 2, Math.max(4, cx.pageRows - 3));
			return true;
		}
		if (mouse.button === "wheel-down" && mouse.action === "press") {
			model.selectRow(model.selectedIndex() + 2, Math.max(4, cx.pageRows - 3));
			return true;
		}
		if (mouse.action === "press" && mouse.button === "left" && hit?.item !== undefined) {
			const idx = Number(hit.item);
			if (!Number.isNaN(idx)) {
				const alreadySelected = model.selectedIndex() === idx && model.focused();
				cx.focus(node);
				model.setFocused(true);
				model.selectRow(idx, Math.max(4, cx.pageRows - 3));
				if (alreadySelected) model.activateSelected();
				return true;
			}
		}
		return false;
	},
});

defineRolePainter("overlay", "omp.app.files.history", (node: UiNode, cx) => {
	const view = termOf<FilesTermProps>(node).historyView;
	if (!view) return { rows: [] };

	const theme = cx.theme;
	const screenRows = cx.height ?? process.stdout.rows ?? 24;
	const width = Math.max(36, Math.min(cx.width, 92));
	const maxHeight = Math.max(10, Math.min(screenRows - 4, 22));
	const innerWidth = width - 2;

	const contentLines: string[] = [""];
	if (view.ops.length === 0) {
		contentLines.push(`  ${theme.fg("dim", "No recorded tool operations in this session.")}`);
	} else {
		for (const op of view.ops) {
			const clock = theme.fg("accent", formatClock(op.timestamp));
			const kindTone =
				op.kind === "created"
					? "success"
					: op.kind === "edited"
						? "warning"
						: op.kind === "error"
							? "error"
							: "muted";
			const suffix = op.summary ? `, ${op.summary}` : "";
			const agentTag = op.agentId ? ` ${theme.fg("accent", `(${op.agentId})`)}` : "";
			contentLines.push(`  ${clock}  ${theme.fg(kindTone, `${op.kind}${suffix}`)}${agentTag}`);
			for (const raw of op.previewLines) {
				const clipped = truncate(raw, Math.max(8, innerWidth - 6));
				const colored = raw.startsWith("+")
					? theme.fg("success", clipped)
					: raw.startsWith("-")
						? theme.fg("error", clipped)
						: theme.fg("dim", clipped);
				contentLines.push(`    ${colored}`);
			}
			contentLines.push("");
		}
	}

	if (view.uncommittedDiff.length > 0) {
		contentLines.push(`  ${theme.fg("warning", theme.style("strong", "NOT YET COMMITTED"))}`);
		for (const raw of view.uncommittedDiff) {
			const clipped = truncate(raw, Math.max(8, innerWidth - 4));
			const colored = raw.startsWith("@@")
				? theme.fg("accent", clipped)
				: raw.startsWith("+")
					? theme.fg("success", clipped)
					: raw.startsWith("-")
						? theme.fg("error", clipped)
						: theme.fg("text", clipped);
			contentLines.push(`  ${colored}`);
		}
		contentLines.push("");
	}

	const bodyCap = Math.max(6, Math.min(maxHeight - 2, contentLines.length));
	const maxScroll = Math.max(0, contentLines.length - bodyCap);
	if (view.scroll > maxScroll) view.scroll = maxScroll;
	const visible = contentLines.slice(view.scroll, view.scroll + bodyCap);
	const below = Math.max(0, contentLines.length - (view.scroll + bodyCap));

	const rows: string[] = [];
	rows.push(topFrame(theme, truncateStart(view.displayPath, Math.max(12, innerWidth - 6)), width, true));
	for (const line of visible) {
		rows.push(framedRow(theme, line, innerWidth, true));
	}
	const hasAnchor = view.ops.some(o => o.anchorNode !== undefined);
	const morePrefix = below > 0 ? `${below} more below · ` : "";
	const jumpHint = hasAnchor ? " · enter go to it in conversation" : "";
	const rawFooter = ` ${morePrefix}↑↓ scroll${jumpHint} · esc close `;
	rows.push(bottomFrame(theme, theme.fg("accent", rawFooter), rawFooter.length, width, true));

	return { rows };
});

defineRoleWidget("overlay", "omp.app.files.history", {
	key(node: UiNode, key: KeyEvent): boolean {
		const model = termOf<FilesTermProps>(node).fileModel;
		if (!model) return false;
		return model.handleKey(key);
	},
});
