/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { FileActivityModel, FileHistoryModal, FilesSidebar } from "../../../src/ui/apps/files";
import "../../../src/ui/styles";

describe("FileActivityModel & FilesSidebar (Narsil-grade explorer)", () => {
	let tempRoot = "";
	let outsideDir = "";

	beforeEach(() => {
		tempRoot = mkdtempSync(path.join(os.tmpdir(), "omp-files-explorer-"));
		outsideDir = mkdtempSync(path.join(os.tmpdir(), "omp-files-elsewhere-"));
		mkdirSync(path.join(tempRoot, "kv"), { recursive: true });
		mkdirSync(path.join(tempRoot, "tests"), { recursive: true });
		writeFileSync(path.join(tempRoot, "README.md"), "# kv-store\nPING, GET, SET\n");
		writeFileSync(path.join(tempRoot, "kv", "__init__.py"), "from .store import Store\n");
		writeFileSync(
			path.join(tempRoot, "kv", "store.py"),
			"class Store:\n    def get(self, k):\n        return None\n",
		);
		writeFileSync(path.join(tempRoot, "tests", "test_store.py"), "def test_ok():\n    assert True\n");
		writeFileSync(path.join(outsideDir, "resp_ref.py"), "# external reference\n");

		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: tempRoot });
		execFileSync("git", ["add", "-A"], { cwd: tempRoot });
		execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-q", "-m", "init"], {
			cwd: tempRoot,
		});
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
	});

	test("scans workspace tree, auto-opens touched folders, tracks subagents & ELSEWHERE, and preserves +created across edits", () => {
		const model = new FileActivityModel();
		model.setCwd(tempRoot);

		// Initially folders are collapsed (`▸ kv/`, `▸ tests/`) and README.md has `none` mark
		const initial = model.rows();
		expect(initial.map(r => `${r.kind}:${r.name}:${r.open ?? ""}:${r.mark}`)).toEqual([
			"dir:kv/:false:none",
			"dir:tests/:false:none",
			"file:README.md::none",
		]);

		// Read kv/store.py with line-range selector → auto-opens `kv/` and marks `store.py` as `read`
		model.notifyToolStarted("c1", "read", { path: "kv/store.py:1-10" });
		expect(model.rows().find(r => r.name === "store.py")?.mark).toBe("active");
		model.notifyToolCompleted("c1", "read", false);

		const afterRead = model.rows();
		expect(afterRead.find(r => r.name === "kv/")?.open).toBe(true);
		expect(afterRead.find(r => r.name === "__init__.py")?.mark).toBe("none");
		expect(afterRead.find(r => r.name === "store.py")?.mark).toBe("read");

		// Subagent creates a brand-new file `kv/server.py`, then edits it → stays `created` (+)
		const serverPath = path.join(tempRoot, "kv", "server.py");
		model.notifyToolStarted(
			"sub1:w1",
			"write",
			{ path: "kv/server.py", content: "def serve():\n    pass\n" },
			{
				agentId: "resp-server",
			},
		);
		const activeRow = model.rows().find(r => r.name === "server.py");
		expect(activeRow?.mark).toBe("active");
		expect(activeRow?.activeAgent).toBe("resp-server");

		writeFileSync(serverPath, "def serve():\n    pass\n");
		model.notifyToolCompleted("sub1:w1", "write", false);
		expect(model.rows().find(r => r.name === "server.py")?.mark).toBe("created");

		// Subsequent edit on a session-created file keeps `+` created mark and records edited op diff
		model.notifyToolStarted("sub1:e1", "edit", {
			input: "[kv/server.py#ABCD]\nPUT 2.=2:\n+    return True",
		});
		writeFileSync(serverPath, "def serve():\n    return True\n");
		model.notifyToolCompleted("sub1:e1", "edit", false);
		expect(model.rows().find(r => r.name === "server.py")?.mark).toBe("created");

		// Edit existing `kv/store.py` → `changed` (~)
		const storePath = path.join(tempRoot, "kv", "store.py");
		model.notifyToolStarted("c2", "edit", { path: "kv/store.py" });
		writeFileSync(storePath, "class Store:\n    def get(self, k):\n        return 42\n");
		model.notifyToolCompleted("c2", "edit", false);
		expect(model.rows().find(r => r.name === "store.py")?.mark).toBe("changed");

		// Touch external file → `ELSEWHERE` section appears
		const extFile = path.join(outsideDir, "resp_ref.py");
		model.notifyToolStarted("c3", "read", { path: extFile });
		model.notifyToolCompleted("c3", "read", false);
		const withElsewhere = model.rows();
		expect(withElsewhere.some(r => r.kind === "section" && r.name === "ELSEWHERE")).toBe(true);
		expect(withElsewhere.some(r => r.elsewhere && r.absPath === extFile && r.mark === "read")).toBe(true);

		// Open File History modal on `kv/store.py` → captures ops + uncommitted git diff
		const history = model.openFileHistory(storePath);
		expect(history.ops.map(o => o.kind)).toEqual(["edited", "read"]);
		expect(history.ops[0]!.previewLines.some(l => l.startsWith("+") || l.startsWith("-"))).toBe(true);
		expect(history.uncommittedDiff.some(l => l.includes("+        return 42"))).toBe(true);
	});

	test("docks bordered sidebar on the LEFT in TermBackend fullscreen & inline modes and supports keyboard + jump navigation", () => {
		const model = new FileActivityModel();
		model.setCwd(tempRoot);

		let jumpedTo: unknown = null;
		const firstMsg = <text key="msg-1" text="First transcript turn" />;
		const targetMsg = <text key="msg-2" text="Edited kv/store.py with TTL support" />;
		model.onJumpToNode = node => {
			jumpedTo = node;
		};

		model.notifyToolStarted("call-edit", "edit", { path: "kv/store.py" }, { anchorNode: targetMsg });
		writeFileSync(path.join(tempRoot, "kv", "store.py"), "class Store:\n    ttl = True\n");
		model.notifyToolCompleted("call-edit", "edit", false, { anchorNode: targetMsg });

		const term = createTestTerminal(
			() => ({
				sidebar: () => (model.historyModal() ? undefined : <FilesSidebar model={model} />),
				main: () => [firstMsg, targetMsg],
				dock: () => <text key="dock" text="> composer prompt" />,
				layer: () => {
					const view = model.historyModal();
					return view ? <FileHistoryModal model={model} view={view} /> : undefined;
				},
			}),
			{
				columns: 104,
				rows: 24,
				screen: () => "fullscreen",
			},
		);

		try {
			const lines = (term.fullscreen() ?? []).map(stripEscapes);
			// Left-docked bordered frame `┌─ files ───┐` sits at column 0 alongside transcript on the right!
			expect(lines[0]?.startsWith("┌─ files ")).toBe(true);
			expect(lines.some(l => l.includes("▾ kv/") && l.includes("│"))).toBe(true);
			expect(lines.some(l => l.includes("~ store.py"))).toBe(true);
			expect(Boolean(lines.at(-1)?.includes("+new") || lines.at(-1)?.includes("+ new"))).toBe(true);

			// Focus sidebar → footer switches to navigation hints, arrows move to `store.py`, Enter opens History modal
			const sideNode = term.surface.sidebar()[0]!;
			model.setFocused(true);
			term.focus(sideNode);
			term.render();

			const focusedLines = (term.fullscreen() ?? []).map(stripEscapes);
			expect(focusedLines.at(-1)?.includes("enter")).toBe(true);

			// Row 0 = `kv/`, Row 1 = `__init__.py`, Row 2 = `store.py`
			term.press("down");
			term.press("down");
			term.press("enter");

			expect(model.historyModal()?.absPath).toBe(path.join(tempRoot, "kv", "store.py"));
			// Focus modal overlay and press Enter to jump to transcript node
			const overlayNode = term.surface.layer()[0]!;
			term.focus(overlayNode);
			term.render();
			const modalLines = (term.fullscreen() ?? []).map(stripEscapes);
			expect(modalLines.some(l => l.includes("NOT YET COMMITTED"))).toBe(true);

			term.press("enter");
			expect(model.historyModal()).toBeNull();
			expect(jumpedTo).toBe(targetMsg);
		} finally {
			term.dispose();
		}
	});
});
