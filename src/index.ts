import type { ContextWithSystemEvent, CustomEntry, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";

const EXTENSION_ID = "pi-ro-mode";
const ENTER_HINT = "[PI READONLY MODE HINT] The user has switched you into readonly mode when you are not allowed to write any files except temporary files (e.g. `/tmp/`, etc.).";
const EXIT_HINT = "[PI READONLY MODE HINT] You are no longer in readonly mode when you are not allowed to write any files except temporary files (e.g. `/tmp/`, etc.).";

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

function getHintsByEntry(branch: readonly SessionEntry[]): Map<string, string> {
	const hints = new Map<string, string>();
	let readonlyMode = false;
	let lastHintMode = false;
	let compacted = false;

	for (const entry of branch) {
		if (isModeEntry(entry)) {
			readonlyMode = entry.data.readonly;
		} else if (entry.type === "compaction") {
			compacted = true;
		} else if (entry.type === "message" && entry.message.role === "user") {
			if (compacted || readonlyMode !== lastHintMode) {
				hints.set(entry.id, readonlyMode ? ENTER_HINT : EXIT_HINT);
				lastHintMode = readonlyMode;
				compacted = false;
			}
		}
	}
	return hints;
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
		const hintsByEntry = getHintsByEntry(ctx.sessionManager.getBranch());
		if (hintsByEntry.size === 0) return;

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
		for (const message of event.messages) {
			if (message.role === "user") {
				const bucket = projectedUsers.get(message.timestamp);
				const user = bucket && takeMatchingUser(bucket, message.content);
				if (user) {
					const hint = hintsByEntry.get(user.entryId);
					if (hint !== undefined) {
						messages.push({
							role: "custom",
							customType: EXTENSION_ID,
							content: hint,
							display: false,
							timestamp: message.timestamp,
						});
					}
				}
			}
			messages.push(message);
		}
		if (messages.length !== event.messages.length) return { messages };
	});
}
