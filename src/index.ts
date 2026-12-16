import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";

const EXTENSION_ID = "pi-ro-mode";
const ENTER_HINT = "[PI READONLY MODE HINT] The user has switched you into readonly mode when you are not allowed to write any files except temporary files (e.g. `/tmp/`, etc.).";
const EXIT_HINT = "[PI READONLY MODE HINT] You are no longer in readonly mode when you are not allowed to write any files except temporary files (e.g. `/tmp/`, etc.).";

type Transcript = ContextWithSystemEvent["messages"];
type UserMessage = Extract<Transcript[number], { role: "user" }>;
type ProjectedUser = { entryId: string; content: UserMessage["content"] };

export default function readonlyModeExtension(pi: ExtensionAPI): void {
	let readonlyMode = false;
	let pending: { after: string | null; hint: string } | undefined;
	const hintsByEntry = new Map<string, string>();

	function bindPendingHint(ctx: ExtensionContext): void {
		const scheduled = pending;
		if (!scheduled) return;

		const branch = ctx.sessionManager.getBranch();
		const boundary = branch.findIndex((entry) => entry.id === scheduled.after);
		if (scheduled.after !== null && boundary === -1) return;

		const userEntry = branch.find((entry, index) =>
			index > boundary && entry.type === "message" && entry.message.role === "user"
		);
		if (!userEntry) return;

		hintsByEntry.set(userEntry.id, scheduled.hint);
		pending = undefined;
	}

	function scheduleHint(ctx: ExtensionContext, hint: string): void {
		bindPendingHint(ctx);
		pending = { after: ctx.sessionManager.getLeafId(), hint };
	}

	pi.registerShortcut("shift+tab", {
		description: "Toggle readonly mode",
		handler: (ctx) => {
			readonlyMode = !readonlyMode;
			scheduleHint(ctx, readonlyMode ? ENTER_HINT : EXIT_HINT);
			ctx.ui.setStatus(EXTENSION_ID, readonlyMode ? "readonly" : undefined);
		},
	});

	pi.on("session_compact", (_event, ctx) => {
		if (readonlyMode) scheduleHint(ctx, ENTER_HINT);
	});

	pi.on("session_tree", (event) => {
		if (pending) pending.after = event.newLeafId;
	});

	pi.on("context_with_system", (event, ctx) => {
		bindPendingHint(ctx);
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
				const index = bucket?.findIndex((user) => isDeepStrictEqual(user.content, message.content));
				if (bucket && index !== undefined && index !== -1) {
					const [user] = bucket.splice(index, 1);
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
