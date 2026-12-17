import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import readonlyModeExtension from "../extensions/pi-readonly-mode.ts";

const enter = "[PI READONLY MODE HINT] You are now in READONLY MODE, in which you are not allowed to write any files except the temporary files (e.g. `/tmp/`, etc.).";
const normal = "[PI READONLY MODE HINT] You are NO LONGER in readonly mode, in which you are not allowed to write any files except the temporary files (e.g. `/tmp/`, etc.).";

function setup() {
	const events = new Map();
	const shortcuts = new Map();
	const status = new Map();
	const notifications = [];
	const sessionManager = SessionManager.inMemory();
	const messageIds = new WeakMap();
	let idle = true;
	let queued = false;

	function projectedMessages(entryId) {
		return sessionManager.buildSessionProjection().entries.find(({ sourceEntry }) => sourceEntry.id === entryId).messages;
	}

	const ctx = {
		isIdle: () => idle,
		hasPendingMessages: () => queued,
		ui: {
			setStatus: (id, text) => text === undefined ? status.delete(id) : status.set(id, text),
			notify: (message) => notifications.push(message),
		},
		sessionManager,
	};

	function reload(reason) {
		events.clear();
		shortcuts.clear();
		status.clear();
		readonlyModeExtension({
			on: (event, handler) => events.set(event, handler),
			registerShortcut: (key, shortcut) => shortcuts.set(key, shortcut),
			appendEntry: (customType, data) => sessionManager.appendCustomEntry(customType, data),
		});
		events.get("session_start")({ reason }, ctx);
	}
	reload("startup");

	return {
		append: (role, content, timestamp = sessionManager.getEntryCount()) => {
			const message = { role, content, timestamp };
			messageIds.set(message, sessionManager.appendMessage(message));
			return message;
		},
		appendCustom: (content) => {
			const entryId = sessionManager.appendCustomMessageEntry("background", content, false);
			const [message] = projectedMessages(entryId);
			messageIds.set(message, entryId);
			return message;
		},
		status,
		notifications,
		setWork: (isIdle, hasPending) => { idle = isIdle; queued = hasPending; },
		toggle: () => shortcuts.get("shift+tab").handler(ctx),
		modeEntries: () => sessionManager.getEntries().filter((entry) => entry.type === "custom").map((entry) => entry.data.readonly),
		compact: (firstKept) => {
			const firstKeptId = firstKept ? messageIds.get(firstKept) : null;
			const summary = `compaction at entry ${sessionManager.getEntryCount()}`;
			return projectedMessages(sessionManager.appendCompaction(summary, firstKeptId, 100));
		},
		failCompaction: (aborted) => events.get("session_compact_failed")?.({ aborted }, ctx),
		branchAt: (message) => {
			const oldLeafId = sessionManager.getLeafId();
			const newLeafId = messageIds.get(message);
			sessionManager.branch(newLeafId);
			events.get("session_tree")({ oldLeafId, newLeafId }, ctx);
		},
		reload,
		request: () => {
			const messages = structuredClone(sessionManager.buildSessionProjection().messages);
			return events.get("context_with_system")({ messages }, ctx)?.messages ?? messages;
		},
	};
}

function hint(content, { timestamp }) {
	return { role: "custom", customType: "pi-readonly-mode", content, display: false, timestamp };
}

test("Shift+Tab records the mode and adds a separate hint before the next user message", () => {
	const s = setup();
	const system = s.append("system", "system message");
	const old = s.append("user", "normal prompt");
	assert.deepEqual(s.request(), [system, old]);

	s.toggle();
	assert.equal(s.status.get("pi-readonly-mode"), "readonly");
	const custom = s.appendCustom("background notification");
	assert.deepEqual(s.request(), [system, old, custom]);
	const first = s.append("user", [{ type: "image", data: "AA==", mimeType: "image/png" }]);
	const second = s.append("user", "queued user message");
	const readonlyRequest = [system, old, custom, hint(enter, first), first, second];
	assert.deepEqual(s.request(), readonlyRequest);
	assert.deepEqual(s.request(), readonlyRequest);

	s.toggle();
	assert.equal(s.status.has("pi-readonly-mode"), false);
	const third = s.append("user", "back to normal");
	assert.deepEqual(s.request(), [...readonlyRequest, hint(normal, third), third]);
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
	assert.equal(s.status.get("pi-readonly-mode"), "readonly");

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
	assert.deepEqual(s.request(), [first, hint(enter, second), second, hint(normal, third), third]);
});

test("repeated compactions restore readonly at the cut before continuing without new input", () => {
	const s = setup();
	s.append("system", "system message");
	s.toggle();
	s.append("user", "readonly prompt");
	const kept = s.append("assistant", [{ type: "text", text: "work in progress" }]);
	s.compact(kept);
	const [system, summary] = s.compact(kept);
	const expected = [system, summary, hint(enter, summary), kept];
	assert.deepEqual(s.request(), expected);

	const next = s.append("user", "new prompt");
	assert.deepEqual(s.request(), [...expected, next]);
	assert.deepEqual(s.modeEntries(), [true]);
});

test("the cut inherits readonly even when the retained range includes an exit", () => {
	const s = setup();
	s.append("system", "system message");
	s.toggle();
	s.append("user", "readonly prompt");
	const kept = s.append("assistant", [{ type: "text", text: "review done" }]);
	s.toggle();
	const next = s.append("user", "back to normal");
	const [system, summary] = s.compact(kept);
	assert.deepEqual(s.request(), [system, summary, hint(enter, summary), kept, hint(normal, next), next]);
});

test("a pending switch at the cut still waits for a user message", () => {
	const s = setup();
	s.append("system", "system message");
	s.append("user", "normal prompt");
	s.toggle();
	const kept = s.appendCustom("background notification");
	const [system, summary] = s.compact(kept);
	const expected = [system, summary, hint(normal, summary), kept];
	assert.deepEqual(s.request(), expected);

	const next = s.append("user", "now readonly");
	assert.deepEqual(s.request(), [...expected, hint(enter, next), next]);
});

test("ordinary compaction adds the normal hint even when readonly was never enabled", () => {
	const s = setup();
	const originalSystem = s.append("system", "system message");
	const old = s.append("user", "normal prompt");
	s.failCompaction(false);
	s.failCompaction(true);
	const next = s.append("user", "still normal");
	assert.deepEqual(s.request(), [originalSystem, old, next]);

	const [system, summary] = s.compact(next);
	const expected = [system, summary, hint(normal, summary), next];
	assert.deepEqual(s.request(), expected);
	const after = s.append("user", "after compaction");
	assert.deepEqual(s.request(), [...expected, after]);
	assert.deepEqual(s.modeEntries(), []);
});

test("a mode change after retain-none compaction takes effect at the next user message", () => {
	const s = setup();
	s.append("system", "system message");
	s.append("user", "normal prompt");
	const [system, summary] = s.compact();
	s.toggle();
	const after = s.append("user", "now readonly");
	assert.deepEqual(s.request(), [system, summary, hint(normal, summary), hint(enter, after), after]);
});

test("branch navigation and session startup restore recorded mode without adding hints or entries", () => {
	const s = setup();
	const system = s.append("system", "system message");
	const root = s.append("user", "original prompt");
	s.toggle();
	const readonlyPrompt = s.append("user", "readonly branch");
	s.toggle();
	const normalPrompt = s.append("user", "exit readonly on this branch");

	s.branchAt(root);
	assert.equal(s.status.has("pi-readonly-mode"), false);
	const ordinaryBranch = s.append("user", "ordinary branch");
	assert.deepEqual(s.request(), [system, root, ordinaryBranch]);

	s.branchAt(readonlyPrompt);
	assert.equal(s.status.get("pi-readonly-mode"), "readonly");
	const stillReadonly = s.append("user", "continue readonly");
	const readonlyRequest = [system, root, hint(enter, readonlyPrompt), readonlyPrompt, stillReadonly];
	assert.deepEqual(s.request(), readonlyRequest);
	const [checkpoint, summary] = s.compact();
	s.reload("reload");
	assert.equal(s.status.get("pi-readonly-mode"), "readonly");
	const compacted = s.append("user", "compacted readonly branch");
	assert.deepEqual(s.request(), [checkpoint, summary, hint(enter, summary), compacted]);

	s.branchAt(normalPrompt);
	s.reload("fork");
	assert.equal(s.status.has("pi-readonly-mode"), false);
	assert.deepEqual(s.request(), [system, root, hint(enter, readonlyPrompt), readonlyPrompt, hint(normal, normalPrompt), normalPrompt]);
	assert.deepEqual(s.modeEntries(), [true, false]);
});
