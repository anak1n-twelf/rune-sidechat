// Pure side chat logic, ported from opencode-sidechat's model.ts: metadata, previews, which messages a side chat
// shows, and the timeline rows it draws. Nothing here touches the host, so it is safe to call from a render.

const M = {};

// Kept in the forked session's own metadata, so a side chat survives reloads and app updates.
M.META_KEY = "sidechat";

/**
 * @typedef {{ parent: string, after?: string, created: number, asked?: string }} Meta
 * `after`: the last message the fork inherited: everything up to it is the parent's history.
 * `asked`: the first question, once asked: names the tab and the session.
 */

const isTable = (x) => typeof x === "object" && x !== null;

// Milliseconds since the Unix epoch. The Luau used `os.time` (second precision), which is enough for ordering.
function now() {
	return Math.floor(Date.now() / 1000) * 1000;
}
M.now = now;

function trim(text) {
	return String(text).replace(/^\s+/, "").replace(/\s+$/, "");
}

function trimEnd(text) {
	return text.replace(/\s+$/, "");
}

function trimStart(text) {
	return text.replace(/^\s+/, "");
}

function startsWith(text, prefix) {
	return text.slice(0, prefix.length) === prefix;
}

M.trim = trim;

// A one-line preview of a text, for tab titles and the session title. Counts characters (code points), not bytes.
function preview(text, max) {
	const limit = max ?? 48;
	const line = trim(String(text ?? "").replace(/\s+/g, " "));
	const chars = Array.from(line);
	if (chars.length <= limit) {
		return line;
	}
	return trimEnd(chars.slice(0, limit - 1).join("")) + "…";
}
M.preview = preview;

// The side chat metadata of a session's info (`GET /api/session/:id`), or undefined when it is not a side chat.
function readMeta(info) {
	if (!isTable(info) || !isTable(info.metadata)) {
		return undefined;
	}
	const raw = info.metadata[M.META_KEY];
	if (!isTable(raw) || typeof raw.parent !== "string") {
		return undefined;
	}
	return {
		parent: raw.parent,
		after: typeof raw.after === "string" ? raw.after : undefined,
		created: typeof raw.created === "number" ? raw.created : 0,
		asked: typeof raw.asked === "string" && raw.asked !== "" ? raw.asked : undefined,
	};
}
M.readMeta = readMeta;

// Plain data for the server: the metadata table of a session with this side chat metadata laid over it.
function withMeta(metadata, meta) {
	const out = {};
	if (isTable(metadata)) {
		for (const [key, value] of Object.entries(metadata)) {
			out[key] = value;
		}
	}
	// Luau tables drop nil fields: leave unset fields out of the payload.
	const entry = { parent: meta.parent, created: meta.created };
	if (meta.after !== undefined && meta.after !== null) entry.after = meta.after;
	if (meta.asked !== undefined && meta.asked !== null) entry.asked = meta.asked;
	out[M.META_KEY] = entry;
	return out;
}
M.withMeta = withMeta;

// Message kinds a side chat shows; switches, idles and compactions stay out of a short side conversation.
const SHOWN = { user: true, assistant: true, synthetic: true, shell: true };

// The server's note to the model that the conversation was forked: context for the model, not for the reader.
function isForkNotice(message) {
	if (typeof message.id === "string" && startsWith(message.id, "msg_fork_notice")) {
		return true;
	}
	return (
		message.type === "synthetic" &&
		typeof message.text === "string" &&
		startsWith(trimStart(message.text), "<fork-notice>")
	);
}
M.isForkNotice = isForkNotice;

// A turn the server could not run ends in an idle with outcome "failed" and no assistant reply: show why.
function failedIdle(message) {
	return message.type === "idle" && message.outcome === "failed";
}
M.failedIdle = failedIdle;

function idleError(message) {
	const errors = Array.isArray(message.error) ? message.error : isTable(message.error) ? [message.error] : [];
	const texts = [];
	for (const error of errors) {
		if (isTable(error) && typeof error.message === "string" && error.message !== "") {
			texts.push(error.message);
		}
	}
	return texts.join("\n");
}
M.idleError = idleError;

function shown(message) {
	return (SHOWN[message.type] === true || failedIdle(message)) && !isForkNotice(message);
}

function created(message) {
	return isTable(message.time) && typeof message.time.created === "number" ? message.time.created : 0;
}

/**
 * Splits a forked session's messages (oldest first) into the inherited history and the side conversation. The
 * boundary is matched by id; when it is outside the loaded window (a long parent), messages made after the fork show.
 * Returns { messages }: the side conversation's shown messages.
 */
function visibleMessages(all, meta) {
	const out = [];
	if (!meta) {
		for (const message of all) {
			if (shown(message)) {
				out.push(message);
			}
		}
		return { messages: out };
	}
	// 1-based position of the boundary, 0 when not found (as the Luau).
	let boundary = 0;
	if (meta.after) {
		for (let index = 0; index < all.length; index++) {
			if (all[index].id === meta.after) {
				boundary = index + 1;
				break;
			}
		}
	}
	for (let index = 0; index < all.length; index++) {
		const message = all[index];
		let own;
		if (boundary > 0) {
			own = index + 1 > boundary;
		} else if (meta.after) {
			own = created(message) >= meta.created;
		} else {
			own = true;
		}
		if (own && shown(message)) {
			out.push(message);
		}
	}
	return { messages: out };
}
M.visibleMessages = visibleMessages;

// A session's folder and when it last changed, from the server's session info.
function directoryOf(info) {
	return isTable(info) && isTable(info.location) && typeof info.location.directory === "string" ? info.location.directory : "";
}
M.directoryOf = directoryOf;

function updatedAt(info) {
	const time = isTable(info.time) ? info.time : {};
	return time.updated ?? time.created ?? 0;
}
M.updatedAt = updatedAt;

// A folder's own name: the last part of its path.
function folderName(directory) {
	const match = /([^\\/]+)[\\/]*$/.exec(directory ?? "");
	return match ? match[1] : (directory ?? "");
}
M.folderName = folderName;

/**
 * The sessions a reader can open, by folder: the folder used last first, and in each the newest first. Subagents
 * and side chats stay out; `query` (lower case) keeps the sessions whose title or folder contains it.
 * Returns [{ directory, name, sessions, updated }].
 */
function groupByFolder(list, query) {
	const groups = new Map();
	for (const info of list) {
		const directory = directoryOf(info);
		if (typeof info.id !== "string" || directory === "" || info.parentID || readMeta(info)) {
			continue;
		}
		const name = folderName(directory);
		if (query && !String(info.title ?? "").toLowerCase().includes(query) && !name.toLowerCase().includes(query)) {
			continue;
		}
		const group = groups.get(directory) ?? { directory, name, sessions: [], updated: 0 };
		group.sessions.push(info);
		group.updated = Math.max(group.updated, updatedAt(info));
		groups.set(directory, group);
	}
	const out = [...groups.values()];
	for (const group of out) {
		group.sessions.sort((a, b) => updatedAt(b) - updatedAt(a));
	}
	return out.sort((a, b) => b.updated - a.updated);
}
M.groupByFolder = groupByFolder;


// A tool call's short label: its name without an MCP server prefix.
function toolLabel(name) {
	let last = name;
	for (const part of name.replace(/__/g, ".").split(".")) {
		if (part !== "") last = part;
	}
	return last !== "" ? last : name;
}
M.toolLabel = toolLabel;

const RUN = ["bash", "shell", "command", "exec", "run", "terminal", "powershell"];
const EDIT = ["edit", "write", "patch", "multiedit", "apply"];
const UNITS = [
	[["websearch", "web_search", "search_web"], "web"],
	[["webfetch", "fetch", "browse", "url"], "page"],
	[["skill"], "skill"],
	[["grep", "glob", "search", "find", "list", "ls", "codesearch"], "search"],
	[["read", "view", "cat", "open"], "file"],
];

function contains(text, words) {
	for (const word of words) {
		if (text.indexOf(word) !== -1) {
			return true;
		}
	}
	return false;
}

// What a tool counts as inside an "Explored" group: file, search, page, web or skill.
function exploreUnit(name) {
	const label = toolLabel(name).toLowerCase();
	for (const unit of UNITS) {
		if (contains(label, unit[0])) {
			return unit[1];
		}
	}
	return undefined;
}
M.exploreUnit = exploreUnit;

// explore, run, edit or other.
function toolKind(name) {
	const label = toolLabel(name).toLowerCase();
	if (label === "question") {
		return "question";
	}
	for (const word of RUN) {
		if (startsWith(label, word)) {
			return "run";
		}
	}
	if (contains(label, EDIT)) {
		return "edit";
	}
	return exploreUnit(name) ? "explore" : "other";
}
M.toolKind = toolKind;

function toolActive(part) {
	const status = isTable(part.state) && part.state.status;
	return status === "running" || status === "streaming";
}
M.toolActive = toolActive;

function round(value) {
	return Math.floor(value + 0.5);
}

/*
	Timeline rows, grouped as OpenCode's own timeline groups a turn: reasoning as "Thought 7s", consecutive tool calls
	of one kind as "Explored 5 pages, 1 skill", and text with the turn's meta under its last part.
	Row fields: kind (user | reasoning | tools | text | error | note), key, gap ("l" | "m"), and per kind:
	text, seconds, active, tool, parts, meta = { agent, model, seconds, speed? }, shell.
*/
function buildRows(messages, running) {
	const rows = [];
	let turnUser = undefined;
	let turnStart = 0;
	let turnRows = [];
	let lastAssistant = undefined;

	function closeTurn(open) {
		if (turnUser && lastAssistant) {
			// The prompt's own choice when the server kept it, else the step that answered it.
			if (!turnUser.agent) {
				turnUser.agent = lastAssistant.agent;
			}
			if (!turnUser.model) {
				turnUser.model = lastAssistant.model;
			}
		}
		if (!open && lastAssistant) {
			let text = undefined;
			for (let index = turnRows.length - 1; index >= 0; index--) {
				if (turnRows[index].kind === "text") {
					text = turnRows[index];
					break;
				}
			}
			const time = lastAssistant.time ?? {};
			const finished = time.completed;
			if (text && typeof finished === "number") {
				const start = turnUser ? turnStart : (time.created ?? finished);
				const streamStart = time.firstToken ?? time.created ?? finished;
				const output = isTable(lastAssistant.tokens) ? (lastAssistant.tokens.output ?? 0) : 0;
				const span = (finished - streamStart) / 1000;
				text.meta = {
					agent: lastAssistant.agent,
					model: lastAssistant.model,
					seconds: Math.max(1, round((finished - start) / 1000)),
					speed: output > 0 && span > 0.2 ? round((output / span) * 10) / 10 : undefined,
				};
			}
		}
		turnUser = undefined;
		turnRows = [];
		lastAssistant = undefined;
		turnStart = 0;
	}

	function push(row) {
		rows.push(row);
		turnRows.push(row);
	}

	for (const message of messages) {
		const kind = message.type;
		if (kind === "user") {
			closeTurn(false);
			const display =
				isTable(message.metadata) && typeof message.metadata.displayText === "string"
					? message.metadata.displayText
					: undefined;
			const row = {
				kind: "user",
				key: message.id,
				// The words typed, not the "Attached file:" lines the server adds for the model.
				text: display && display !== "" ? display : (message.text ?? ""),
				gap: "l",
				// The footer under a prompt: when it was asked, and the agent and model it went with.
				moment: isTable(message.time) ? message.time : undefined,
				agent: typeof message.agent === "string" && message.agent !== "" ? message.agent : undefined,
				model: isTable(message.model) ? message.model : undefined,
			};
			rows.push(row);
			turnUser = row;
			turnStart = created(message);
		} else if (kind === "assistant") {
			lastAssistant = message;
			const time = message.time ?? {};
			const content = Array.isArray(message.content) ? message.content : [];
			for (let i0 = 0; i0 < content.length; i0++) {
				const part = content[i0];
				// 1-based like the Luau, so keys stay the same.
				const key = `${message.id}:${i0 + 1}`;
				if (part.type === "reasoning") {
					const partTime = part.time ?? {};
					const finished = partTime.completed ?? time.completed;
					const active = (finished === undefined || finished === null) && running;
					const body = part.text ?? "";
					if (trim(body) !== "" || active) {
						const start = partTime.created ?? time.created ?? 0;
						push({
							kind: "reasoning",
							key,
							text: body,
							active,
							gap: "m",
							seconds:
								finished !== undefined && finished !== null
									? Math.max(1, round((finished - start) / 1000))
									: undefined,
						});
					}
				} else if (part.type === "tool") {
					const kindOfTool = toolKind(part.name ?? "");
					// Questions still waiting have their own card, in the composer's place.
					if (kindOfTool === "question" && toolActive(part)) {
						continue;
					}
					if (kindOfTool === "question" && dismissed(part)) {
						push({ kind: "dismissed", key, gap: "m" });
						continue;
					}
					const previous = turnRows[turnRows.length - 1];
					if (previous && previous.kind === "tools" && previous.tool === kindOfTool) {
						previous.parts.push(part);
						previous.active = previous.active || toolActive(part);
					} else {
						push({ kind: "tools", key, tool: kindOfTool, parts: [part], active: toolActive(part), gap: "m" });
					}
				} else if (typeof part.text === "string" && trim(part.text) !== "") {
					push({ kind: "text", key, text: part.text, gap: "m" });
				}
			}
			if (isTable(message.error) && message.error.type === "aborted") {
				push({ kind: "interrupted", key: `${message.id}:error`, gap: "m" });
			} else if (isTable(message.error)) {
				push({ kind: "error", key: `${message.id}:error`, text: message.error.message ?? "", gap: "m" });
			}
		} else if (kind === "shell") {
			push({ kind: "note", key: message.id, text: message.command ?? "", shell: true, gap: "m" });
		} else if (kind === "synthetic") {
			const description = message.description;
			const text = typeof description === "string" && description !== "" ? description : (message.text ?? "");
			push({ kind: "note", key: message.id, text, shell: false, gap: "m" });
		} else if (failedIdle(message)) {
			push({ kind: "error", key: `${message.id}:error`, text: idleError(message), gap: "m" });
		}
	}
	closeTurn(running);

	return rows;
}
M.buildRows = buildRows;

// Counts of an "Explored" group's tools by what they touched, in the order the main timeline lists them.
function exploreCounts(parts) {
	const counts = {};
	for (const part of parts) {
		const unit = exploreUnit(part.name ?? "") ?? "file";
		counts[unit] = (counts[unit] ?? 0) + 1;
	}
	const out = [];
	for (const unit of ["web", "page", "search", "file", "skill"]) {
		if (counts[unit]) {
			out.push([unit, counts[unit]]);
		}
	}
	return out;
}
M.exploreCounts = exploreCounts;

// The calls an `execute` script made, shaped like tool parts. OpenCode lists them in its metadata once it ends;
// undefined for any other tool and for a script that still runs, went to the background or called nothing. Its `search`
// only looks up which tools exist, so it is left out.
function scriptCalls(part) {
	const state = isTable(part.state) ? part.state : {};
	if (toolLabel(part.name ?? "") !== "execute" || toolActive(part) || !isTable(state.metadata)) {
		return undefined;
	}
	const list = Array.isArray(state.metadata.toolCalls) ? state.metadata.toolCalls : [];
	const calls = list
		.filter((call) => isTable(call) && typeof call.tool === "string" && call.tool !== "search")
		.map((call) => ({ type: "tool", name: call.tool, state: { status: call.status, input: call.input } }));
	return calls.length > 0 ? calls : undefined;
}
M.scriptCalls = scriptCalls;

// What a row of tools did, with each script opened into its calls: { parts, groups, failed }. `groups` is
// [{ tool, parts }] by kind, in the order they first appear, and undefined when the row holds no such script.
function toolWork(row) {
	const parts = [];
	let scripts = false;
	let failed = false;
	for (const part of row.parts) {
		const calls = scriptCalls(part);
		const state = isTable(part.state) ? part.state : {};
		failed = failed || state.status === "error" || (calls !== undefined && state.metadata.error === true);
		scripts = scripts || calls !== undefined;
		for (const call of calls ?? [part]) {
			failed = failed || (isTable(call.state) && call.state.status === "error");
			parts.push(call);
		}
	}
	if (!scripts) {
		return { parts, groups: undefined, failed };
	}
	const groups = [];
	for (const part of parts) {
		const kind = toolKind(part.name ?? "");
		const tool = kind === "question" ? "other" : kind;
		const known = groups.find((group) => group.tool === tool);
		if (known) {
			known.parts.push(part);
		} else {
			groups.push({ tool, parts: [part] });
		}
	}
	return { parts, groups, failed };
}
M.toolWork = toolWork;

// Questions the user closed without answering.
function dismissed(part) {
	const state = isTable(part.state) ? part.state : {};
	return state.status === "error" && isTable(state.error) && state.error.type === "aborted";
}

// The questions a question tool asked and what was answered: [{ question, answer }].
function questionsOf(part) {
	const state = isTable(part.state) ? part.state : {};
	const asked = isTable(state.input) && Array.isArray(state.input.questions) ? state.input.questions : [];
	const given = isTable(state.metadata) && Array.isArray(state.metadata.answers) ? state.metadata.answers : [];
	return asked.map((entry, index) => ({
		question: String((entry && entry.question) ?? ""),
		answer: Array.isArray(given[index]) ? given[index].join(", ") : "",
	}));
}
M.questionsOf = questionsOf;

const HINT_KEYS = ["description", "filePath", "path", "command", "pattern", "query", "url", "file"];
const PATH_KEYS = { filePath: true, path: true, file: true };

// The one input detail that says what a tool call is about, such as the file it reads.
function toolHint(input) {
	if (!isTable(input)) {
		return "";
	}
	for (const key of HINT_KEYS) {
		const value = input[key];
		if (typeof value === "string" && trim(value) !== "") {
			let text = value;
			if (PATH_KEYS[key]) {
				// Lua pattern "([^\\/]+)[\\/]*$": the last path segment, trailing separators ignored.
				const match = /([^\\/]+)[\\/]*$/.exec(value);
				text = match ? match[1] : value;
			}
			return preview(text, 60);
		}
	}
	return "";
}
M.toolHint = toolHint;

// The session a server event is about, from the shapes its payloads carry.
function eventSession(data) {
	if (!isTable(data)) {
		return undefined;
	}
	if (typeof data.sessionID === "string") {
		return data.sessionID;
	}
	for (const key of ["info", "message", "part", "session"]) {
		const value = data[key];
		if (isTable(value)) {
			if (typeof value.sessionID === "string") {
				return value.sessionID;
			}
			if ((key === "info" || key === "session") && typeof value.id === "string" && startsWith(value.id, "ses_")) {
				return value.id;
			}
		}
	}
	return undefined;
}
M.eventSession = eventSession;

// A server list answer's items: `{ "data": [...] }` or `[...]`. Always an array (a non-list answer has none).
function items(json) {
	if (!isTable(json)) {
		return [];
	}
	if (isTable(json.data)) {
		return Array.isArray(json.data) ? json.data : [];
	}
	return Array.isArray(json) ? json : [];
}
M.items = items;

// A server object answer: `{ "data": {...} }` or the object itself.
function object(json) {
	if (isTable(json) && isTable(json.data)) {
		return json.data;
	}
	return json;
}
M.object = object;

module.exports = M;
