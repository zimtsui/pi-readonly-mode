import assert from "node:assert/strict";
import { test } from "node:test";
import readonlyModeExtension from "../src/index.ts";

const enter = "[PI READONLY MODE HINT] The user has switched you into readonly mode when you are not allowed to write any files except temporary files (e.g. `/tmp/`, etc.).";
const exit = "[PI READONLY MODE HINT] You are no longer in readonly mode when you are not allowed to write any files except temporary files (e.g. `/tmp/`, etc.).";

function setup() {
	const events = new Map();
	const shortcuts = new Map();
	const status = new Map();
	const notifications = [];
	const entries = [];
	let leaf = null;
	let idle = true;
	let queued = false;

	function appendEntry(fields) {
		leaf = { id: String(entries.length), parent: leaf, ...fields };
		entries.push(leaf);
		return leaf;
	}

	function getBranch() {
		const branch = [];
		for (let entry = leaf; entry; entry = entry.parent) branch.push(entry);
		return branch.reverse();
	}

	const ctx = {
		isIdle: () => idle,
		hasPendingMessages: () => queued,
		ui: {
			setStatus: (id, text) => text === undefined ? status.delete(id) : status.set(id, text),
			notify: (message) => notifications.push(message),
		},
		sessionManager: {
			getBranch,
			buildSessionProjection: () => {
				const branch = getBranch();
				const compaction = branch.findLast((entry) => entry.type === "compaction");
				const start = compaction ? branch.indexOf(compaction.firstKept) : 0;
				return {
					entries: branch.slice(start).map((sourceEntry) => ({
						sourceEntry,
						messages: sourceEntry.type === "message" ? [sourceEntry.message] : [],
					})),
				};
			},
		},
	};

	function reload(reason) {
		events.clear();
		shortcuts.clear();
		status.clear();
		readonlyModeExtension({
			on: (event, handler) => events.set(event, handler),
			registerShortcut: (key, shortcut) => shortcuts.set(key, shortcut),
			appendEntry: (customType, data) => appendEntry({ type: "custom", customType, data }),
		});
		events.get("session_start")({ reason }, ctx);
	}
	reload("startup");

	return {
		append: (role, content, timestamp = entries.length) => {
			const message = { role, content, timestamp };
			appendEntry({ type: "message", message });
			return message;
		},
		status,
		notifications,
		setWork: (isIdle, hasPending) => { idle = isIdle; queued = hasPending; },
		toggle: () => shortcuts.get("shift+tab").handler(ctx),
		modeEntries: () => entries.filter((entry) => entry.type === "custom").map((entry) => entry.data.readonly),
		compact: (firstKept) => {
			const entry = appendEntry({ type: "compaction" });
			entry.firstKept = firstKept ? entries.find((entry) => entry.message === firstKept) : entry;
		},
		failCompaction: (aborted) => events.get("session_compact_failed")?.({ aborted }, ctx),
		branchAt: (message) => {
			const oldLeafId = leaf?.id;
			leaf = entries.find((entry) => entry.message === message);
			events.get("session_tree")({ oldLeafId, newLeafId: leaf.id }, ctx);
		},
		reload,
		request: () => {
			const projection = ctx.sessionManager.buildSessionProjection();
			const messages = structuredClone(projection.entries.flatMap((entry) => entry.messages));
			return events.get("context_with_system")({ messages }, ctx)?.messages ?? messages;
		},
	};
}

function hint(content, { timestamp }) {
	return { role: "custom", customType: "pi-ro-mode", content, display: false, timestamp };
}

test("Shift+Tab records the mode and adds a separate hint before the next user message", () => {
	const s = setup();
	const system = s.append("system", "system message");
	const old = s.append("user", "normal prompt");
	assert.deepEqual(s.request(), [system, old]);

	s.toggle();
	assert.equal(s.status.get("pi-ro-mode"), "readonly");
	const custom = s.append("custom", "background notification");
	assert.deepEqual(s.request(), [system, old, custom]);
	const first = s.append("user", [{ type: "image", data: "AA==", mimeType: "image/png" }]);
	const second = s.append("user", "queued user message");
	const readonlyRequest = [system, old, custom, hint(enter, first), first, second];
	assert.deepEqual(s.request(), readonlyRequest);
	assert.deepEqual(s.request(), readonlyRequest);

	s.toggle();
	assert.equal(s.status.has("pi-ro-mode"), false);
	const third = s.append("user", "back to normal");
	assert.deepEqual(s.request(), [...readonlyRequest, hint(exit, third), third]);
	assert.deepEqual(s.modeEntries(), [true, false]);
});

test("active work and undelivered messages each block toggling without appending or deferring an entry", () => {
	const s = setup();
	s.toggle();
	const old = s.append("user", "readonly prompt");

	s.setWork(false, false);
	s.toggle();
	s.setWork(true, true);
	s.toggle();
	assert.equal(s.notifications.length, 2);
	assert.deepEqual(s.modeEntries(), [true]);
	assert.equal(s.status.get("pi-ro-mode"), "readonly");

	const queued = s.append("user", "delivered steering message");
	s.setWork(true, false);
	assert.deepEqual(s.request(), [hint(enter, old), old, queued]);
	assert.deepEqual(s.modeEntries(), [true]);

	s.toggle();
	assert.deepEqual(s.modeEntries(), [true, false]);
});

test("toggling back before a user message adds records but no duplicate hint", () => {
	const s = setup();
	s.toggle();
	s.toggle();
	const first = s.append("user", "first prompt");
	assert.deepEqual(s.request(), [first]);

	s.toggle();
	const second = s.append("user", "readonly prompt");
	s.toggle();
	s.toggle();
	const third = s.append("user", "still readonly");
	assert.deepEqual(s.request(), [first, hint(enter, second), second, third]);
	assert.deepEqual(s.modeEntries(), [true, false, true, false, true]);
});

test("identical user messages with the same timestamp match their own entries in transcript order", () => {
	const s = setup();
	const first = s.append("user", "same content", 42);
	s.toggle();
	const second = s.append("user", "same content", 42);
	s.toggle();
	const third = s.append("user", "same content", 42);
	assert.deepEqual(s.request(), [first, hint(enter, second), second, hint(exit, third), third]);
});

test("successful readonly compactions coalesce and re-arm even when an earlier hint is still visible", () => {
	const s = setup();
	s.toggle();
	const kept = s.append("user", "kept prompt");
	s.compact(kept);
	s.compact(kept);
	assert.deepEqual(s.request(), [hint(enter, kept), kept]);
	const tool = s.append("toolResult", "continuation without new user input");
	assert.deepEqual(s.request(), [hint(enter, kept), kept, tool]);
	const next = s.append("user", "new prompt");
	assert.deepEqual(s.request(), [hint(enter, kept), kept, tool, hint(enter, next), next]);
	assert.deepEqual(s.modeEntries(), [true]);
});

test("ordinary compaction sends an exit hint even if the branch has never been readonly", () => {
	const s = setup();
	const old = s.append("user", "normal prompt");
	s.failCompaction(false);
	s.failCompaction(true);
	const next = s.append("user", "still normal");
	assert.deepEqual(s.request(), [old, next]);

	s.compact(next);
	assert.deepEqual(s.request(), [next]);
	const after = s.append("user", "after compaction");
	assert.deepEqual(s.request(), [next, hint(exit, after), after]);
	assert.deepEqual(s.modeEntries(), []);
});

test("a mode change after compaction does not send a second hint", () => {
	const s = setup();
	s.append("user", "normal prompt");
	s.compact();
	s.toggle();
	const after = s.append("user", "now readonly");
	assert.deepEqual(s.request(), [hint(enter, after), after]);
});

test("branch navigation and session startup restore recorded mode without adding hints or entries", () => {
	const s = setup();
	const root = s.append("user", "original prompt");
	s.toggle();
	const readonlyPrompt = s.append("user", "readonly branch");
	s.toggle();
	const normalPrompt = s.append("user", "exit readonly on this branch");

	s.branchAt(root);
	assert.equal(s.status.has("pi-ro-mode"), false);
	const ordinaryBranch = s.append("user", "ordinary branch");
	assert.deepEqual(s.request(), [root, ordinaryBranch]);

	s.branchAt(readonlyPrompt);
	assert.equal(s.status.get("pi-ro-mode"), "readonly");
	const stillReadonly = s.append("user", "continue readonly");
	const readonlyRequest = [root, hint(enter, readonlyPrompt), readonlyPrompt, stillReadonly];
	assert.deepEqual(s.request(), readonlyRequest);
	s.compact();
	s.reload("reload");
	assert.equal(s.status.get("pi-ro-mode"), "readonly");
	const compacted = s.append("user", "compacted readonly branch");
	assert.deepEqual(s.request(), [hint(enter, compacted), compacted]);

	s.branchAt(normalPrompt);
	s.reload("fork");
	assert.equal(s.status.has("pi-ro-mode"), false);
	assert.deepEqual(s.request(), [root, hint(enter, readonlyPrompt), readonlyPrompt, hint(exit, normalPrompt), normalPrompt]);
	assert.deepEqual(s.modeEntries(), [true, false]);
});
