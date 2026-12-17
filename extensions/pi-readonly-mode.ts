import type { ContextWithSystemEvent, CustomEntry, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";

const EXTENSION_ID = "pi-readonly-mode";
const READONLY_HINT = "[PI READONLY MODE HINT] You are now in READONLY MODE, in which you are not allowed to write any files except the temporary files (e.g. `/tmp/`, etc.).";
const NORMAL_HINT = "[PI READONLY MODE HINT] You are NO LONGER in readonly mode, in which you are not allowed to write any files except the temporary files (e.g. `/tmp/`, etc.).";

type Transcript = ContextWithSystemEvent["messages"];
type UserMessage = Extract<Transcript[number], { role: "user" }>;
type ProjectedUser = { entryId: string; content: UserMessage["content"] };

type ModeData = { readonly: boolean };
type ModeEntry = CustomEntry & { data: ModeData };

function isModeEntry(entry: SessionEntry): entry is ModeEntry {
	// This extension always supplies ModeData when appending its own entries.
	return entry.type === "custom" && entry.customType === EXTENSION_ID;
}

function getReadonlyMode(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getBranch().findLast(isModeEntry)?.data.readonly ?? false;
}

function getHints(branch: readonly SessionEntry[]): { hintsByEntry: Map<string, string>; compactionHint?: string } {
	const firstKeptEntryId = branch.findLast((entry) => entry.type === "compaction")?.firstKeptEntryId;
	const hintsByEntry = new Map<string, string>();
	let readonlyMode = false;
	let lastHintMode = false;
	let compactionHint: string | undefined;

	for (const entry of branch) {
		// The cut inherits the mode last applied to a user message, not a pending toggle.
		if (entry.id === firstKeptEntryId) compactionHint = lastHintMode ? READONLY_HINT : NORMAL_HINT;

		if (isModeEntry(entry)) {
			readonlyMode = entry.data.readonly;
		} else if (entry.type === "message" && entry.message.role === "user" && readonlyMode !== lastHintMode) {
			hintsByEntry.set(entry.id, readonlyMode ? READONLY_HINT : NORMAL_HINT);
			lastHintMode = readonlyMode;
		}
	}
	return { hintsByEntry, compactionHint };
}

function makeHint(content: string, timestamp: number): Extract<Transcript[number], { role: "custom" }> {
	return { role: "custom", customType: EXTENSION_ID, content, display: false, timestamp };
}

function takeMatchingUser(bucket: ProjectedUser[], content: UserMessage["content"]): ProjectedUser | undefined {
	for (const [index, user] of bucket.entries()) {
		if (!isDeepStrictEqual(user.content, content)) continue;
		bucket.splice(index, 1);
		return user;
	}
}

export default function readonlyModeExtension(pi: ExtensionAPI): void {
	function syncStatus(_event: unknown, ctx: ExtensionContext): void {
		ctx.ui.setStatus(EXTENSION_ID, getReadonlyMode(ctx) ? "readonly" : undefined);
	}

	pi.registerShortcut("shift+tab", {
		description: "Toggle readonly mode",
		handler: (ctx) => {
			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Wait for Pi to finish before switching readonly mode.", "info");
				return;
			}
			const readonlyMode = !getReadonlyMode(ctx);
			pi.appendEntry<ModeData>(EXTENSION_ID, { readonly: readonlyMode });
			ctx.ui.setStatus(EXTENSION_ID, readonlyMode ? "readonly" : undefined);
		},
	});

	pi.on("session_start", syncStatus);
	pi.on("session_tree", syncStatus);

	pi.on("context_with_system", (event, ctx) => {
		const { hintsByEntry, compactionHint } = getHints(ctx.sessionManager.getBranch());
		if (hintsByEntry.size === 0 && compactionHint === undefined) return;

		// Request messages are copies. Use the session projection to recover their source
		// entry IDs, consuming equal messages in transcript order if timestamps collide.
		const projectedUsers = new Map<number, ProjectedUser[]>();
		for (const { sourceEntry, messages } of ctx.sessionManager.buildSessionProjection().entries) {
			for (const message of messages) {
				if (message.role !== "user") continue;
				const user = { entryId: sourceEntry.id, content: message.content };
				const bucket = projectedUsers.get(message.timestamp);
				if (bucket) bucket.push(user);
				else projectedUsers.set(message.timestamp, [user]);
			}
		}

		const messages: Transcript = [];
		let pendingCompactionHint = compactionHint;
		for (const message of event.messages) {
			if (message.role === "user") {
				const bucket = projectedUsers.get(message.timestamp);
				const user = bucket && takeMatchingUser(bucket, message.content);
				if (user) {
					const hint = hintsByEntry.get(user.entryId);
					if (hint !== undefined) messages.push(makeHint(hint, message.timestamp));
				}
			}
			messages.push(message);
			if (message.role === "compactionSummary" && pendingCompactionHint !== undefined) {
				messages.push(makeHint(pendingCompactionHint, message.timestamp));
				pendingCompactionHint = undefined;
			}
		}
		if (messages.length !== event.messages.length) return { messages };
	});
}
