// A chat's messages, kept current from the server's events. The first read takes one page; from then on each
// event changes only the part it is about, so a long reply costs its own words and not the whole history again.
// The projection follows the server's own (`packages/core/src/session/message-updater.ts`). Pure: no host calls.

const M = {};

const isTable = (x) => typeof x === "object" && x !== null;

// What an event asks of the caller, besides a redraw.
// NONE: nothing here changed. DRAW: the messages changed in place. TAIL: something arrived that this module does
// not project, so read the newest messages. RELOAD: history itself changed, so read the first page again.
M.NONE = 0;
M.DRAW = 1;
M.TAIL = 2;
M.RELOAD = 3;

function find(messages, id) {
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].id === id) {
			return messages[index];
		}
	}
	return undefined;
}

// The `ordinal`-th part of a kind. The server numbers text and reasoning apart, from 0.
function partAt(message, type, ordinal) {
	let seen = 0;
	let last;
	for (const part of message.content) {
		if (part.type === type) {
			if (seen === ordinal) {
				return part;
			}
			seen += 1;
			last = part;
		}
	}
	return ordinal === undefined ? last : undefined;
}

function toolOf(message, id) {
	for (let index = message.content.length - 1; index >= 0; index--) {
		const part = message.content[index];
		if (part.type === "tool" && part.id === id) {
			return part;
		}
	}
	return undefined;
}

// Events that say nothing about what the timeline draws.
const QUIET = {
	"session.viewed": true,
	"session.usage.recorded": true,
	"session.usage.updated": true,
	"session.renamed": true,
	"session.metadata.updated": true,
	"session.permissions": true,
	"session.archived": true,
	"session.unarchived": true,
	"session.created": true,
	"session.forked": true,
	"session.agent.selected": true,
	"session.model.selected": true,
	"session.instructions.updated": true,
	"session.inbox.delivery.changed": true,
	"session.execution.started": true,
	"session.tool.input.delta": true,
	"session.tool.input.ended": true,
	"session.tool.durable": true,
	"session.tool.progress": true,
	"session.compaction.started": true,
	"session.compaction.delta": true,
	"session.retry.scheduled": true,
};

/**
 * Applies one event to `messages` (oldest first, changed in place). Returns what is left to do: NONE, DRAW, TAIL
 * or RELOAD.
 */
function apply(messages, event, now) {
	const type = event.type;
	const data = isTable(event.data) ? event.data : {};
	if (QUIET[type]) {
		return M.NONE;
	}
	if (type.startsWith("session.revert.") || type === "session.compaction.ended") {
		return M.RELOAD;
	}
	// A prompt waits here from the moment it is sent until the agent takes it up.
	if (type === "session.inbox.enqueued") {
		const item = isTable(data.item) ? data.item : {};
		if (item.type !== "user" || !isTable(item.payload) || find(messages, data.inboxID)) {
			return M.NONE;
		}
		messages.push({
			id: data.inboxID,
			type: "user",
			text: item.payload.text ?? "",
			metadata: item.payload.metadata,
			time: { created: now },
			queued: true,
		});
		return M.DRAW;
	}
	if (type === "session.inbox.cancelled") {
		const at = messages.findIndex((message) => message.id === data.inboxID && message.queued);
		if (at < 0) {
			return M.NONE;
		}
		messages.splice(at, 1);
		return M.DRAW;
	}
	const id = data.assistantMessageID;
	if (type === "session.step.started" && typeof id === "string") {
		const known = find(messages, id);
		if (known) {
			known.error = undefined;
			known.time = { created: data.started ?? now };
			return M.DRAW;
		}
		for (const message of messages) {
			if (message.type === "assistant" && isTable(message.time) && typeof message.time.completed !== "number") {
				message.time.completed = now;
			}
		}
		messages.push({
			id,
			type: "assistant",
			agent: data.agent,
			model: data.model,
			time: { created: data.started ?? now },
			content: [],
		});
		return M.DRAW;
	}
	if (typeof id !== "string") {
		return M.TAIL;
	}
	const message = find(messages, id);
	if (!message || !Array.isArray(message.content)) {
		return M.TAIL;
	}
	message.time = isTable(message.time) ? message.time : { created: now };
	switch (type) {
		case "session.step.first-token":
			message.time.firstToken = now;
			return M.NONE;
		case "session.step.streamed":
			return M.NONE;
		case "session.step.ended":
		case "session.step.failed":
			message.time.completed = message.time.completed ?? now;
			message.finish = data.finish;
			if (data.tokens) {
				message.tokens = data.tokens;
			}
			if (type === "session.step.failed" && isTable(data.error)) {
				message.error = data.error;
			}
			return M.DRAW;
		case "session.text.started":
		case "session.reasoning.started": {
			const kind = type === "session.text.started" ? "text" : "reasoning";
			// A read may already hold the part: the event is then news of something known.
			if (partAt(message, kind, data.ordinal ?? -1)) {
				return M.NONE;
			}
			message.content.push(kind === "text" ? { type: kind, text: "" } : { type: kind, text: "", time: { created: now } });
			return M.DRAW;
		}
		case "session.text.delta":
		case "session.reasoning.delta": {
			const part = partAt(message, type === "session.text.delta" ? "text" : "reasoning", data.ordinal);
			if (!part) {
				return M.TAIL;
			}
			part.text = (part.text ?? "") + (data.delta ?? "");
			return M.DRAW;
		}
		case "session.text.ended":
		case "session.reasoning.ended": {
			const part = partAt(message, type === "session.text.ended" ? "text" : "reasoning", data.ordinal);
			if (!part) {
				return M.TAIL;
			}
			// The whole text: whatever a delta missed or repeated around a read is put right here.
			part.text = data.text ?? part.text;
			if (part.type === "reasoning") {
				part.time = { created: part.time?.created ?? now, completed: now };
			}
			return M.DRAW;
		}
		case "session.tool.input.started":
			if (!toolOf(message, data.id)) {
				message.content.push({
					type: "tool",
					id: data.id,
					name: data.name,
					time: { created: now },
					state: { status: "streaming", input: "" },
				});
			}
			return M.DRAW;
		case "session.tool.called":
		case "session.tool.success":
		case "session.tool.failed": {
			const part = toolOf(message, data.id);
			if (!part) {
				return M.TAIL;
			}
			const before = isTable(part.state) ? part.state : {};
			part.time = isTable(part.time) ? part.time : { created: now };
			if (type === "session.tool.called") {
				part.time.ran = now;
				part.state = { status: "running", input: data.input };
				return M.DRAW;
			}
			part.time.completed = now;
			part.state = {
				status: type === "session.tool.success" ? "completed" : "error",
				input: isTable(before.input) ? before.input : {},
				content: data.content,
				metadata: data.metadata,
				error: data.error,
			};
			return M.DRAW;
		}
	}
	return M.TAIL;
}
M.apply = apply;

// A read taken while a reply streams can be a few words behind what the events already brought.
function keepLonger(known, read) {
	if (read.type !== "assistant" || !Array.isArray(known.content) || !Array.isArray(read.content)) {
		return read;
	}
	if (isTable(read.time) && typeof read.time.completed === "number") {
		return read;
	}
	for (let index = 0; index < read.content.length; index++) {
		const mine = known.content[index];
		const theirs = read.content[index];
		if (mine && mine.type === theirs.type && typeof mine.text === "string" && typeof theirs.text === "string") {
			if (mine.text.length > theirs.text.length && mine.text.startsWith(theirs.text)) {
				theirs.text = mine.text;
			}
		}
	}
	return read;
}

/**
 * Lays the newest messages of a read (oldest first) over the known ones. Returns the list, or undefined when the
 * two do not touch: more arrived than the read holds, so the first page has to be read again.
 */
function mergeTail(messages, tail) {
	if (tail.length === 0 || messages.length === 0) {
		return tail.slice();
	}
	const at = {};
	for (let index = 0; index < messages.length; index++) {
		at[messages[index].id] = index;
	}
	let first = -1;
	for (const message of tail) {
		if (at[message.id] !== undefined) {
			first = at[message.id];
			break;
		}
	}
	if (first < 0) {
		return undefined;
	}
	const fresh = {};
	for (const message of tail) {
		fresh[message.id] = true;
	}
	const out = [];
	for (let index = 0; index < messages.length; index++) {
		if (index < first) {
			out.push(messages[index]);
		}
	}
	for (const message of tail) {
		out.push(at[message.id] === undefined ? message : keepLonger(messages[at[message.id]], message));
	}
	// A message made by an event since the read was taken is newer than all of it.
	const newest = tail[tail.length - 1];
	const cut = at[newest.id];
	if (cut !== undefined) {
		for (let index = cut + 1; index < messages.length; index++) {
			if (!fresh[messages[index].id]) {
				out.push(messages[index]);
			}
		}
	}
	return out;
}
M.mergeTail = mergeTail;

// An older page (oldest first) in front of the known messages.
function prepend(messages, page) {
	const known = {};
	for (const message of messages) {
		known[message.id] = true;
	}
	return page.filter((message) => !known[message.id]).concat(messages);
}
M.prepend = prepend;

module.exports = M;
