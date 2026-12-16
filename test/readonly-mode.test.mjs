import assert from "node:assert/strict";
import { test } from "node:test";
import readonlyModeExtension from "../src/index.ts";

const enter = "[PI READONLY MODE HINT] The user has switched you into readonly mode when you are not allowed to write any files except temporary files (e.g. `/tmp/`, etc.).";
const exit = "[PI READONLY MODE HINT] You are no longer in readonly mode when you are not allowed to write any files except temporary files (e.g. `/tmp/`, etc.).";

function setup() {
	const events = new Map();
	const shortcuts = new Map();
	const status = new Map();
	let nextId = 0;
	let branch = [];
	let projection = [];
	const ctx = {
		ui: { setStatus: (id, text) => text === undefined ? status.delete(id) : status.set(id, text) },
		sessionManager: {
			getBranch: () => branch,
			getLeafId: () => branch.at(-1)?.id ?? null,
			buildSessionProjection: () => ({
				entries: projection.map((sourceEntry) => ({ sourceEntry, messages: [sourceEntry.message] })),
			}),
		},
	};
	readonlyModeExtension({
		on: (event, handler) => events.set(event, handler),
		registerShortcut: (key, shortcut) => shortcuts.set(key, shortcut),
	});

	function append(role, content, timestamp = nextId) {
		const message = { role, content, timestamp };
		const entry = { id: String(nextId++), type: "message", message };
		branch.push(entry);
		projection.push(entry);
		return message;
	}

	return {
		append,
		status,
		toggle: () => shortcuts.get("shift+tab").handler(ctx),
		compact: (retained) => {
			const entry = { id: String(nextId++), type: "compaction" };
			branch.push(entry);
			projection = projection.filter(({ message }) => retained.includes(message));
			events.get("session_compact")({ compactionEntry: entry }, ctx);
		},
		failCompaction: () => events.get("session_compact_failed")?.({}, ctx),
		branchAt: (message) => {
			const index = branch.findIndex((entry) => entry.message === message);
			branch = branch.slice(0, index + 1);
			projection = projection.filter((entry) => branch.includes(entry));
			events.get("session_tree")({ newLeafId: branch.at(-1)?.id ?? null }, ctx);
		},
		request: () => {
			const messages = structuredClone(projection.map(({ message }) => message));
			return events.get("context_with_system")({ messages }, ctx)?.messages ?? messages;
		},
	};
}

function hint(content, { timestamp }) {
	return { role: "custom", customType: "pi-ro-mode", content, display: false, timestamp };
}

test("Shift+Tab changes the footer; each transition adds one separate hint before the next user message", () => {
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
});

test("the final toggle wins when there has been no intervening user message", () => {
	const s = setup();
	s.toggle();
	s.toggle();
	const first = s.append("user", "first prompt");
	assert.deepEqual(s.request(), [hint(exit, first), first]);
});

test("rapidly queued identical user messages match their own entry in transcript order", () => {
	const s = setup();
	const first = s.append("user", "same content", 42);
	s.toggle();
	const second = s.append("user", "same content", 42);
	s.toggle();
	const third = s.append("user", "same content", 42);
	assert.deepEqual(s.request(), [first, hint(enter, second), second, hint(exit, third), third]);
});

test("successful readonly compaction re-arms the hint without labeling retained messages", () => {
	const s = setup();
	s.toggle();
	const old = s.append("user", "summarized prompt");
	assert.deepEqual(s.request(), [hint(enter, old), old]);
	const kept = s.append("user", "kept prompt");

	s.compact([kept]);
	assert.deepEqual(s.request(), [kept]);
	s.compact([kept]);
	const next = s.append("user", "new prompt");
	assert.deepEqual(s.request(), [kept, hint(enter, next), next]);
});

test("failed compaction does not re-arm; normal compaction does not overwrite a pending exit", () => {
	const s = setup();
	s.toggle();
	const first = s.append("user", "first prompt");
	assert.deepEqual(s.request(), [hint(enter, first), first]);

	s.failCompaction();
	const next = s.append("user", "next prompt");
	assert.deepEqual(s.request(), [hint(enter, first), first, next]);

	s.toggle();
	s.compact([]);
	const normal = s.append("user", "normal prompt");
	assert.deepEqual(s.request(), [hint(exit, normal), normal]);
});

test("branch navigation does not attach a pending hint to a historical user message", () => {
	const s = setup();
	const earlier = s.append("user", "original prompt");
	s.append("user", "abandoned prompt");
	s.toggle();
	s.branchAt(earlier);
	assert.deepEqual(s.request(), [earlier]);
	const next = s.append("user", "new branch prompt");
	assert.deepEqual(s.request(), [earlier, hint(enter, next), next]);
});
