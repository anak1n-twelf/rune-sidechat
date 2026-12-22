// Side chat: forks the routed session into a side chat that opens beside it, drawn as a session page (timeline,
// add, the agent and model pickers, Send/Stop) with a composer of its own. The main thread keeps working and never
// sees what is asked there. Port of the opencode-sidechat Desktop GUI plugin's fork semantics.
//
// Port notes (Luau -> Psychoscript): every function that reaches `Server.RequestAsync`, `Menu.OpenAsync`,
// `Workspace.PickFileAsync` or `task.wait` is `async` and awaited by its callers up to the handler, task or command.
// `request` returns [value, err] (the Luau multi-return); `infoFor` / `messagesFor` return [value, status].

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const model = require("./model");
const chat = require("./chat");
const picker = require("./picker");
const feed = require("./feed");
const dock = require("./dock");

// The instance panel that holds one tab per side chat; a tab's instance id is the fork's session id.
const PANEL = "chat";
// While a reply is due and no event says so, read its newest messages this often.
const POLL_SECONDS = 1.5;
// Coalesces bursts of events into one read, and a stream's words into one redraw.
const EVENT_COALESCE = 0.25;
const DRAW_COALESCE = 0.05;
// Messages in the first read and in each older page, and in a read of what is new.
const PAGE = 30;
const TAIL = 10;
// Pages read on opening at most, looking for the question the newest steps answer.
const FIRST_PAGES = 4;

const isTable = (x) => typeof x === "object" && x !== null;
// os.clock(): seconds, only compared with itself.
const clock = () => Date.now() / 1000;

module.exports = plugin.defineWindow((ctx) => {
	const i18n = ctx.GetService("I18n");
	const server = ctx.GetService("Server");
	const servers = ctx.GetService("Servers");
	const sessions = ctx.GetService("Sessions");
	const app = ctx.GetService("App");
	const layout = ctx.GetService("Layout");
	const menu = ctx.GetService("Menu");
	const popover = ctx.GetService("Popover");
	const system = ctx.GetService("System");
	const toast = ctx.GetService("Toast");
	const store = ctx.GetService("Store");

	// The composer pill a reader put away, per thread: how many side chats it had then. It comes back
	// once the thread gets another one, or with "Show side chats".
	const hiddenPills = store.Value("hiddenPills", {});
	function pillHidden(sessionId, count) {
		const all = hiddenPills.Get();
		const at = isTable(all) ? all[sessionId] : undefined;
		return typeof at === "number" && count <= at;
	}
	function setPillHidden(sessionId, count) {
		const all = hiddenPills.Get();
		const nextValue = {};
		if (isTable(all)) {
			for (const [key, value] of Object.entries(all)) {
				nextValue[key] = value;
			}
		}
		if (count === undefined || count === null) {
			delete nextValue[sessionId];
		} else {
			nextValue[sessionId] = count;
		}
		hiddenPills.Set(nextValue);
	}
	const contractMatch = /^(\d+)\.(\d+)/.exec(String(ctx.contract ?? ""));
	const cmajor = contractMatch ? Number(contractMatch[1]) : NaN;
	const cminor = contractMatch ? Number(contractMatch[2]) || 0 : 0;
	const canDismissPill = cmajor === 1 && cminor >= 16;
	// System:PickFileAsync arrived in 1.15; before it, Add takes a path typed into a popover. Probed too: a host
	// may report the contract without the method.
	const workspace = ctx.GetService("Workspace");
	// The picker moved from System to Workspace; a host has it in one of the two.
	const filePicker = [workspace, system].find((service) => service && typeof service.PickFileAsync === "function");
	const canPickFile = cmajor === 1 && cminor >= 15 && filePicker !== undefined;
	// The path field of the Add popover on hosts without a file picker.
	const attachPathEditor = ctx.CreateEditor("");

	function t(key, args) {
		return i18n.T(key, args);
	}

	// 1.22 hides a side chat with Sessions.SetOwner instead of archiving its session. Older hosts lack the
	// method, so the archive calls stay as the fallback there.
	const canSetOwner = typeof sessions.SetOwner === "function";

	// Marks or clears this plugin's ownership of a session; true when the host accepted it.
	function ownSession(id, spec) {
		if (typeof sessions.SetOwner !== "function") {
			return false;
		}
		try {
			sessions.SetOwner(id, spec);
			return true;
		} catch (e) {
			return false;
		}
	}

	// Ownership lasts as long as the window, so each start hides the side chats again, all but those whose tab was
	// closed: they were given back to the session list.
	const released = ctx.GetService("Store").Value("released", {});
	function releasedNow() {
		const value = released.Get();
		return isTable(value) ? value : {};
	}
	function hideChat(id) {
		if (releasedNow()[id]) {
			const next = { ...releasedNow() };
			delete next[id];
			released.Set(next);
		}
		return ownSession(id, { hideFromList: true, badge: "side" });
	}
	function giveBack(id) {
		released.Set({ ...releasedNow(), [id]: true });
		ownSession(id, null);
	}

	// The session the window is on: the current route in 1.22, else the routed session.
	function currentSessionId() {
		try {
			if (app && typeof app.Route === "function") {
				const route = app.Route();
				if (
					isTable(route) &&
					route.kind === "session" &&
					typeof route.sessionId === "string" &&
					route.sessionId !== ""
				) {
					return route.sessionId;
				}
			}
		} catch (e) {
			// Host without App.Route or a failed read: fall back to the routed session.
		}
		const routed = sessions.Routed();
		return routed && typeof routed.id === "string" && routed.id !== "" ? routed.id : undefined;
	}

	// A menu contribution a host may reject must not stop the rest of the plugin from loading.
	function addMenuItem(spec) {
		if (typeof ctx.AddMenuItem !== "function") {
			return;
		}
		try {
			ctx.AddMenuItem(spec);
		} catch (e) {
			// Ignore: the menu item is optional.
		}
	}

	// Redraws whatever reads plugin state; its version goes into memo versions.
	const changed = ctx.CreateSignal();
	// Bumped when the list of side chats on the server changes (one started, the sweep archived some).
	let listVersion = 0;
	let disposed = false;
	ctx.Disposing.Connect(() => {
		disposed = true;
	});

	const ARCHIVED = "/api/session?archived=true&limit=200&order=desc";
	const ACTIVE = "/api/session?archived=false&limit=200&order=desc";

	const chats = {};

	// The server this window works with. A chat keeps the one it was opened on.
	function serverKey() {
		return servers.Current() ?? "local";
	}

	// A new session that has no id yet: its folder and server name it until the first message makes the session.
	const DRAFT = "draft:";
	function draftId(directory, key) {
		return `${DRAFT}${key ?? serverKey()}\n${directory}`;
	}

	function chatFor(id, key) {
		const existing = chats[id];
		if (existing) {
			return existing;
		}
		const created = {
			id,
			server: key ?? serverKey(),
			// Bumped when the questions and approvals waiting here may have changed.
			asks: 0,
			// Subagents of this chat that asked for something.
			askers: {},
			seen: 0,
			infoVersion: 0,
			busy: undefined,
			sending: false,
			due: 0,
			completed: 0,
			scheduled: false,
			info: undefined,
			messages: undefined,
			meta: undefined,
			editor: undefined,
			expanded: {},
			paths: [],
			copied: {},
		};
		if (id.startsWith(DRAFT)) {
			const at = id.indexOf("\n");
			created.server = id.slice(DRAFT.length, at);
			created.draft = id.slice(at + 1);
			created.messages = [];
			created.info = { location: { directory: created.draft }, ...draftModel(created.server, created.draft) };
		}
		chats[id] = created;
		return created;
	}

	// A new session starts with the model its project used last, else the last one used anywhere.
	function draftModel(key, directory) {
		const [all] = sessionsList(key);
		const used = all.filter((info) => isTable(info.model)).sort((a, b) => model.updatedAt(b) - model.updatedAt(a));
		const from = used.find((info) => model.directoryOf(info) === directory) ?? used[0];
		return from ? { model: from.model } : {};
	}

	function enc(text) {
		return server.EncodeUri(text);
	}

	// One request; returns [the answer's JSON, undefined], or [undefined, why it failed]. A refused call throws.
	async function requestJson(method, path, body, key) {
		let response;
		try {
			response = await server.RequestAsync(method, path, body, key ? { server: key } : undefined);
		} catch (e) {
			return [undefined, String((e && e.message) || e)];
		}
		if (!response.ok) {
			let reason = response.error;
			if (!reason || reason === "") {
				reason = `${response.status} ${String(response.text ?? "").slice(0, 200)}`;
			}
			return [undefined, reason];
		}
		return [response.json, undefined];
	}

	// The same, with the answer's payload out of its `data`.
	async function request(method, path, body, key) {
		const [json, err] = await requestJson(method, path, body, key);
		return [err ? undefined : model.object(json), err];
	}

	let drawing = false;
	function drawSoon() {
		if (drawing) {
			return;
		}
		drawing = true;
		task.delay(DRAW_COALESCE, () => {
			drawing = false;
			if (!disposed) {
				changed.Fire();
			}
		});
	}

	// Reads again what may have changed without an event: the newest messages, and what waits for an answer.
	function refresh(id) {
		const state = chatFor(id);
		state.asks += 1;
		tailSoon(state);
		changed.Fire();
	}

	// Reads -------------------------------------------------------------------------------------------------

	// The fork's session info, safe in a render or a tab list: a cached read that redraws when it lands.
	// Returns [info, status].
	function infoFor(id) {
		const state = chatFor(id);
		if (state.draft) {
			return [state.info, "ready"];
		}
		const resource = server.Resource(`/api/session/${enc(id)}`, state.infoVersion, { server: state.server });
		if (resource.status === "ready" && isTable(resource.json)) {
			state.info = model.object(resource.json);
		}
		return [state.info, resource.status];
	}

	function metaFor(id) {
		const state = chatFor(id);
		const info = infoFor(id)[0];
		return model.readMeta(info) ?? state.meta;
	}

	function oldestFirst(json) {
		return model.items(json).slice().reverse();
	}
	function messagesPath(state, query) {
		return `/api/session/${enc(state.id)}/message?${query}`;
	}

	// The first read: the newest page, and a few more while no question is among them. `feed.js` keeps it current.
	async function load(state) {
		if (state.reading || state.draft || disposed) {
			return;
		}
		state.reading = true;
		state.again = false;
		let list = [];
		let cursor;
		let err;
		for (let page = 0; page < FIRST_PAGES; page++) {
			const query = cursor ? `limit=${PAGE}&cursor=${enc(cursor)}` : `limit=${PAGE}&order=desc`;
			const [json, why] = await requestJson("GET", messagesPath(state, query), undefined, state.server);
			if (why) {
				err = why;
				break;
			}
			const found = oldestFirst(json);
			list = feed.prepend(list, found);
			cursor = found.length === PAGE && isTable(json.cursor) ? json.cursor.next : undefined;
			if (!cursor || list.some((message) => message.type === "user")) {
				break;
			}
		}
		state.reading = false;
		if (disposed) {
			return;
		}
		if (err && list.length === 0) {
			state.failed = err;
			changed.Fire();
			return;
		}
		state.failed = undefined;
		state.messages = list;
		state.older = cursor ?? undefined;
		settle(state);
		if (state.again) {
			tailSoon(state);
		}
		changed.Fire();
	}

	// What is new: the newest few messages laid over the known ones.
	async function tail(state) {
		if (state.reading || state.draft || disposed) {
			state.again = true;
			return;
		}
		if (!state.messages) {
			await load(state);
			return;
		}
		state.reading = true;
		state.again = false;
		const [json, err] = await requestJson("GET", messagesPath(state, `limit=${TAIL}&order=desc`), undefined, state.server);
		state.reading = false;
		if (disposed || err) {
			return;
		}
		const merged = feed.mergeTail(state.messages, oldestFirst(json));
		if (!merged) {
			await load(state);
			return;
		}
		state.messages = merged;
		settle(state);
		if (state.again) {
			tailSoon(state);
		}
		changed.Fire();
	}

	function tailSoon(state) {
		if (state.scheduled || state.draft) {
			return;
		}
		state.scheduled = true;
		task.delay(EVENT_COALESCE, async () => {
			state.scheduled = false;
			await tail(state);
		});
	}

	// A turn's end is in the history too, for when its event was missed.
	function settle(state) {
		const last = state.messages[state.messages.length - 1];
		if (last && last.type === "idle" && !state.sending) {
			state.busy = false;
			state.due = 0;
		}
	}

	async function loadOlder(id) {
		const state = chatFor(id);
		if (!state.older || state.readingOlder) {
			return;
		}
		state.readingOlder = true;
		changed.Fire();
		const query = `limit=${PAGE}&cursor=${enc(state.older)}`;
		const [json, err] = await requestJson("GET", messagesPath(state, query), undefined, state.server);
		state.readingOlder = false;
		if (err) {
			toast.Show({ title: t("timeline.olderFailed"), description: err, variant: "error" });
		} else if (state.messages) {
			const found = oldestFirst(json);
			state.messages = feed.prepend(state.messages, found);
			state.older = found.length === PAGE && isTable(json.cursor) ? (json.cursor.next ?? undefined) : undefined;
		}
		changed.Fire();
	}

	// The chat's messages, oldest first, safe in a render: the first call starts the read that a redraw follows.
	function messagesFor(id) {
		const state = chatFor(id);
		if (!state.messages && !state.reading && !state.failed) {
			state.busy = state.busy ?? sessions.Get(id, state.server)?.busy;
			task.spawn(() => load(state));
		}
		return state.messages ?? [];
	}

	// What waits for the reader here, this chat's own and its subagents'.
	function waitingFor(id, kind) {
		const state = chatFor(id);
		if (state.draft) {
			return [];
		}
		const out = [];
		for (const owner of [id, ...Object.keys(state.askers)]) {
			const resource = server.Resource(`/api/session/${enc(owner)}/${kind}`, state.asks, { server: state.server });
			if (resource.status === "ready") {
				for (const item of model.items(resource.json)) {
					if (isTable(item) && typeof item.id === "string" && !(state.answered && state.answered[item.id])) {
						out.push(item);
					}
				}
			}
		}
		return out;
	}
	const permissionsFor = (id) => waitingFor(id, "permission");
	const formsFor = (id) => waitingFor(id, "form");

	// Every session a reader can open on a server. Returns [list, status].
	const lists = {};
	function sessionsList(key) {
		const resource = server.Resource("/api/session?archived=false&parentID=null&limit=200&order=desc", listVersion, {
			server: key,
		});
		if (resource.status === "ready") {
			lists[key] = model.items(resource.json);
		}
		return [lists[key] ?? [], resource.status];
	}

	// Rune unarchives a fork while processing a prompt. Both lists can contain reopenable side chats.
	function collectSideChats(parentId, archived, active) {
		const out = [];
		const seen = {};
		for (const list of [model.items(archived), model.items(active)]) {
			for (const info of list) {
				const meta = model.readMeta(info);
				if (meta && meta.parent === parentId && typeof info.id === "string" && !seen[info.id]) {
					seen[info.id] = true;
					out.push({ info, created: meta.created, id: info.id });
				}
			}
		}
		// Newest first; equal times by id, descending.
		out.sort((a, b) => {
			if (a.created === b.created) {
				return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
			}
			return a.created > b.created ? -1 : 1;
		});
		return out;
	}

	function sideChatsOf(parentId) {
		const archived = server.Resource(ARCHIVED, listVersion);
		const active = server.Resource(ACTIVE, listVersion);
		return collectSideChats(parentId, archived.json, active.json);
	}

	// Actions -------------------------------------------------------------------------------------------------

	function openChat(parentId, forkId, background) {
		const options = { sessionId: parentId, instance: forkId };
		if (background !== undefined) {
			options.background = background;
		}
		layout.OpenPanel(PANEL, options);
	}

	// The server makes a side chat active for a prompt. On hosts without SetOwner, put it back in the archive
	// when that turn has ended; 1.22 keeps it hidden with ownership instead.
	function archiveAfterTurn(state) {
		if (canSetOwner || state.archiveScheduled || disposed) {
			return;
		}
		const serverKey = servers.Current();
		state.archiveScheduled = true;
		task.delay(EVENT_COALESCE, async () => {
			state.archiveScheduled = false;
			if (disposed || state.sending || state.busy || servers.Current() !== serverKey) {
				return;
			}
			const [, err] = await request("PATCH", `/api/session/${enc(state.id)}`, { archived: true }, state.server);
			if (!err && !disposed) {
				state.infoVersion += 1;
				listVersion += 1;
				changed.Fire();
			}
		});
	}

	// Names the tab and the session after the first question, so both read like what was asked.
	async function nameAfter(id, text) {
		const state = chatFor(id);
		const meta = metaFor(id);
		if (!meta || meta.asked) {
			return;
		}
		const asked = model.preview(text, 80);
		const named = { parent: meta.parent, after: meta.after, created: meta.created, asked };
		state.meta = named;
		const metadata = model.withMeta(state.info && state.info.metadata, named);
		const [, err] = await request("PATCH", `/api/session/${enc(id)}`, {
			title: t("session.title", { title: model.preview(text, 60) }),
			metadata,
		}, state.server);
		if (!err) {
			state.infoVersion += 1;
			listVersion += 1;
			changed.Fire();
		}
	}

	// The session a draft becomes, or undefined when the server refused it.
	async function createSession(state) {
		const body = { location: { directory: state.draft } };
		if (isTable(state.info.model)) {
			body.model = state.info.model;
		}
		if (state.info.agent) {
			body.agent = state.info.agent;
		}
		const [info, err] = await request("POST", "/api/session", body, state.server);
		if (err || !isTable(info) || typeof info.id !== "string") {
			toast.Show({ title: t("dock.newFailed"), description: err, variant: "error" });
			return undefined;
		}
		const created = chatFor(info.id, state.server);
		created.info = info;
		created.messages = [];
		created.paths = state.paths;
		return created;
	}

	// The first message of a new session: makes the session, then sends there.
	async function sendDraft(state, text) {
		state.sending = true;
		changed.Fire();
		const created = await createSession(state);
		state.sending = false;
		if (!created || disposed) {
			changed.Fire();
			return;
		}
		if (state.editor) {
			state.editor.SetText("");
		}
		delete chats[state.id];
		listVersion += 1;
		second.adopt(state.id, created.id);
		await send(created.id, text);
	}

	async function send(id, value) {
		const state = chatFor(id);
		const text = model.trim(value ?? (state.editor && state.editor.Text()) ?? "");
		const paths = state.paths;
		if ((text === "" && paths.length === 0) || state.sending) {
			return;
		}
		if (state.draft) {
			await sendDraft(state, text);
			return;
		}
		state.sending = true;
		if (state.editor) {
			state.editor.SetText("");
		}
		changed.Fire();
		// The prompt's body: its files go by path, and metadata.displayText keeps the bubble reading what
		// was typed rather than the "Attached file:" lines the server adds for the model (Prompt::body_with).
		const body = { text };
		if (paths.length > 0) {
			body.attachments = paths;
			body.metadata = { displayText: text, attachments: paths };
		}
		const completed = state.completed;
		const [, err] = await request("POST", `/api/session/${enc(id)}/prompt`, body, state.server);
		state.sending = false;
		if (disposed) {
			return;
		}
		if (err) {
			// Nothing typed is lost: the words go back to the field, which a new chat has yet to draw.
			if (!state.editor) {
				state.editor = chat.newEditor(state, api);
			}
			if (state.editor.Text() === "") {
				state.editor.SetText(text);
			}
			toast.Show({ title: t("toast.send"), description: err, variant: "error" });
			changed.Fire();
			return;
		}
		if (paths.length > 0) {
			state.paths = [];
		}
		if (state.completed === completed) {
			state.busy = true;
			state.due = clock() + 45;
		} else {
			archiveAfterTurn(state);
		}
		refresh(id);
		await nameAfter(id, text);
	}

	async function stop(id) {
		const [, err] = await request("POST", `/api/session/${enc(id)}/interrupt`, undefined, chatFor(id).server);
		if (err) {
			toast.Show({ title: t("toast.stop"), description: err, variant: "error" });
		}
		refresh(id);
	}

	// Answers an approval. A subagent's belongs to its own session.
	async function reply(id, asked, decision) {
		const owner = asked.sessionID ?? id;
		await settleAsk(id, asked.id, "toast.send", () =>
			request("POST", `/api/session/${enc(owner)}/permission/${enc(asked.id)}/reply`, { decision }, chatFor(id).server),
		);
	}

	// Answers an agent's questions, or puts them away without an answer (which ends the agent's turn).
	async function answerForm(id, form, answer) {
		await settleAsk(id, form.id, "question.failed", () =>
			request("POST", `/api/session/${enc(form.sessionID ?? id)}/form/${enc(form.id)}/reply`, { answer }, chatFor(id).server),
		);
	}
	async function dismissForm(id, form) {
		await settleAsk(id, form.id, "question.failed", () =>
			request("DELETE", `/api/session/${enc(form.sessionID ?? id)}/form/${enc(form.id)}`, undefined, chatFor(id).server),
		);
	}

	// Sends an answer and takes its card away at once; the card comes back when the server refused it.
	async function settleAsk(id, askId, failure, call) {
		const state = chatFor(id);
		const [, err] = await call();
		if (err) {
			toast.Show({ title: t(failure), description: err, variant: "error" });
		} else {
			state.answered = { ...state.answered, [askId]: true };
		}
		refresh(id);
	}

	function capitalize(text) {
		if (text === "") {
			return "";
		}
		return text.slice(0, 1).toUpperCase() + text.slice(1);
	}

	// Files the server reads by path: the type says how the chip and the model read them, when a name says it.
	const MIME = {
		md: "text/markdown",
		txt: "text/plain",
		log: "text/plain",
		json: "application/json",
		jsonl: "application/jsonl",
		toml: "application/toml",
		yaml: "application/yaml",
		yml: "application/yaml",
		csv: "text/csv",
		xml: "application/xml",
		html: "text/html",
		css: "text/css",
		js: "text/javascript",
		jsx: "text/javascript",
		ts: "text/typescript",
		tsx: "text/typescript",
		py: "text/x-python",
		go: "text/x-go",
		rs: "text/x-rust",
		luau: "text/x-luau",
		lua: "text/x-lua",
		sh: "text/x-sh",
		ps1: "text/x-powershell",
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		webp: "image/webp",
		svg: "image/svg+xml",
		pdf: "application/pdf",
		zip: "application/zip",
	};

	// Adds a path to a side chat's next prompt; the server reads the file by path.
	function addPath(state, raw) {
		const path = model.trim(raw ?? "");
		if (path === "") {
			return false;
		}
		const nameMatch = /[^/\\]+$/.exec(path);
		const name = nameMatch ? nameMatch[0] : path;
		const extMatch = /\.([A-Za-z0-9]+)$/.exec(name);
		const extension = (extMatch ? extMatch[1] : "").toLowerCase();
		const mime = Object.prototype.hasOwnProperty.call(MIME, extension) ? MIME[extension] : "application/octet-stream";
		state.paths.push({ name, mime, path });
		changed.Fire();
		return true;
	}

	// The composer's Add: a file from the system's picker where the host has one, else a path typed into the
	// plugin's popover. Both end in `addPath`.
	async function attach(id) {
		const state = chatFor(id);
		if (state.sending) {
			return;
		}
		if (!canPickFile) {
			attachPathEditor.SetText("");
			popover.Open({ id: "attach", anchorKey: `add:${id}`, triggerKey: `add:${id}`, data: { chatId: id } });
			return;
		}
		// The official host takes `{ title }` and answers the chosen paths (or null); the fork took the title and
		// answered `{ path, error }`. Try the official shape first, then the fork's.
		let picked;
		try {
			picked = await filePicker.PickFileAsync({ title: t("composer.add") });
		} catch (e) {
			try {
				picked = await filePicker.PickFileAsync(t("composer.add"));
			} catch (e2) {
				toast.Show({ title: t("composer.attachFailed"), description: String(e2), variant: "error" });
				return;
			}
		}
		if (picked === undefined || picked === null) {
			return;
		}
		if (typeof picked === "string") {
			addPath(state, picked);
			return;
		}
		if (Array.isArray(picked)) {
			for (const path of picked) {
				if (typeof path === "string" && path !== "") {
					addPath(state, path);
				}
			}
			return;
		}
		if (isTable(picked)) {
			if (picked.error && picked.error !== "") {
				toast.Show({ title: t("composer.attachFailed"), description: picked.error, variant: "error" });
				return;
			}
			if (!picked.path || picked.path === "") {
				return;
			}
			addPath(state, picked.path);
		}
	}

	// `index` is 1-based, as the chips pass it.
	function detach(id, index) {
		const state = chatFor(id);
		if (state.paths[index - 1]) {
			state.paths.splice(index - 1, 1);
			changed.Fire();
		}
	}

	// The server's agents, read once per server, for the composer's agent picker (/api/agent).
	const agentsByServer = {};
	async function agentsFor(key) {
		const cached = agentsByServer[key];
		if (cached) {
			return cached;
		}
		const [list, err] = await request("GET", "/api/agent", undefined, key);
		if (err) {
			return [];
		}
		const out = [];
		for (const agent of model.items(list)) {
			if (isTable(agent) && typeof agent.id === "string" && agent.mode !== "subagent" && agent.hidden !== true) {
				out.push(agent);
			}
		}
		agentsByServer[key] = out;
		return out;
	}

	// The composer's agent picker: the app's menu beside the trigger, the session switched to the picked agent
	// (session.switchAgent: POST /api/session/:id/agent).
	async function pickAgent(id) {
		const state = chatFor(id);
		const info = state.info;
		const current = isTable(info) && typeof info.agent === "string" && info.agent !== "" ? info.agent : "build";
		const items = [];
		for (const agent of await agentsFor(state.server)) {
			items.push({ id: agent.id, title: capitalize(agent.id), checked: agent.id === current });
		}
		if (items.length === 0) {
			return;
		}
		const picked = await menu.OpenAsync({ anchorKey: `agent:${id}`, label: t("agent.title"), items });
		if (!picked || picked === current) {
			return;
		}
		if (state.draft) {
			state.info.agent = picked;
			changed.Fire();
			return;
		}
		const [, err] = await request("POST", `/api/session/${enc(id)}/agent`, { agent: picked }, state.server);
		if (err) {
			toast.Show({ title: t("agent.failed"), description: err, variant: "error" });
			return;
		}
		state.infoVersion += 1;
		changed.Fire();
	}

	// The composer's model picker: the app's Select model dialog, drawn by the plugin (search, provider sections,
	// the session's model checked, and its efforts on a second step). `session.switchModel` does the switch.
	const modelPicker = picker.create({
		ctx,
		t,
		changed,
		chatFor,
		infoFor,
	});
	modelPicker.mount();
	async function pickModel(id) {
		await modelPicker.open(id);
	}

	/*
		Forks a session into a side chat: the fork carries the whole conversation as context, opens beside it with
		a composer of its own, and the main thread keeps working without ever seeing it. `parentId` defaults to the
		routed session; with `question`, it is asked right away (`/side <question>`).
	*/
	let starting = false;
	async function start(parentId, question) {
		const routed = sessions.Routed();
		let parent = routed;
		if (typeof parentId === "string" && parentId !== "") {
			const known = sessions.Get(parentId);
			if (known) {
				parent = known;
			} else if (routed && routed.id === parentId) {
				parent = routed;
			} else {
				parent = { id: parentId, title: "" };
			}
		}
		if (!parent || typeof parent.id !== "string" || parent.id === "") {
			toast.Info(t("toast.noSession"));
			return;
		}
		if (starting) {
			return;
		}
		starting = true;
		const busy = toast.Show({ title: t("toast.starting"), variant: "loading", persistent: true });
		function finish() {
			busy.Dismiss();
			starting = false;
		}
		function fail(err) {
			finish();
			toast.Show({ title: t("toast.failed"), description: err, variant: "error" });
		}

		const [head, headErr] = await request("GET", `/api/session/${enc(parent.id)}/message?limit=1&order=desc`);
		if (headErr) {
			return fail(headErr);
		}
		if (model.items(head).length === 0) {
			finish();
			toast.Show({ title: t("toast.empty"), description: t("toast.empty.body") });
			return;
		}
		const [fork, forkErr] = await request("POST", `/api/session/${enc(parent.id)}/fork`, {});
		if (forkErr || !isTable(fork) || typeof fork.id !== "string") {
			return fail(forkErr);
		}
		const forkId = fork.id;
		// Everything up to the fork's last message is inherited context; the tab shows what comes after.
		const [tail] = await request("GET", `/api/session/${enc(forkId)}/message?limit=1&order=desc`);
		const last = model.items(tail)[0];
		const meta = {
			parent: parent.id,
			after: last && typeof last.id === "string" ? last.id : undefined,
			created: model.now(),
		};
		const parentTitle = typeof parent.title === "string" && parent.title !== "" ? parent.title : t("session.untitled");
		const title = t("session.title", { title: model.preview(parentTitle, 60) });
		const metadata = model.withMeta(fork.metadata, meta);
		const body = { title, metadata };
		if (!canSetOwner) {
			// Older host: archived: a side chat stays out of the session list; it lives under its parent here.
			body.archived = true;
		}
		const [, patchErr] = await request("PATCH", `/api/session/${enc(forkId)}`, body);
		if (patchErr) {
			return fail(patchErr);
		}
		if (canSetOwner) {
			// 1.22: hidden from the session list with a short badge, without archiving the fork.
			const owned = hideChat(forkId);
			if (!owned) {
				// The host rejected SetOwner: fall back to archiving so the fork stays out of the list.
				await request("PATCH", `/api/session/${enc(forkId)}`, { archived: true });
			}
		}
		const state = chatFor(forkId);
		state.meta = meta;
		fork.title = title;
		fork.metadata = metadata;
		state.info = fork;
		listVersion += 1;
		finish();
		openChat(parent.id, forkId);
		changed.Fire();
		if (typeof question === "string" && model.trim(question) !== "") {
			await send(forkId, question);
		}
	}

	// Reopens the routed session's side chats as tabs, the newest selected. Starts one when there is none.
	async function showAll() {
		const routed = sessions.Routed();
		if (!routed) {
			toast.Info(t("toast.noSession"));
			return;
		}
		const serverKey = servers.Current();
		const [archived, archivedErr] = await request("GET", ARCHIVED);
		if (disposed || servers.Current() !== serverKey) {
			return;
		}
		const [active, activeErr] = await request("GET", ACTIVE);
		if (disposed || servers.Current() !== serverKey) {
			return;
		}
		const found = collectSideChats(routed.id, archived, active);
		const err = archivedErr ?? activeErr;
		if (found.length === 0) {
			if (err) {
				toast.Show({ title: t("toast.failed"), description: err, variant: "error" });
			} else {
				const now = sessions.Routed();
				if (now && now.id === routed.id) {
					await start();
				}
			}
			return;
		}
		// Oldest first in the background; the newest (first in the list) last and selected.
		for (let index = found.length - 1; index >= 0; index--) {
			openChat(routed.id, found[index].id, index > 0);
		}
	}

	/*
		Once per server, every unarchived session that carries side chat metadata leaves the session list again: with
		SetOwner on 1.22, archived on older hosts.
	*/
	const swept = {};
	async function sweep() {
		const key = servers.Current() ?? "local";
		if (disposed || swept[key] || (!canSetOwner && !server.CanWrite())) {
			return;
		}
		swept[key] = true;
		const [list, err] = await request("GET", ACTIVE);
		if (err) {
			delete swept[key];
			return;
		}
		let archived = 0;
		for (const info of model.items(list)) {
			if (disposed || (servers.Current() ?? "local") !== key) {
				delete swept[key];
				return;
			}
			if (!isTable(info)) {
				continue;
			}
			if (canSetOwner) {
				if (model.readMeta(info) && !releasedNow()[info.id]) {
					ownSession(info.id, { hideFromList: true, badge: "side" });
				}
				continue;
			}
			const isArchived = isTable(info.time) && info.time.archived !== undefined && info.time.archived !== null;
			const session = typeof info.id === "string" ? sessions.Get(info.id) : null;
			if (model.readMeta(info) && !isArchived && !(session && session.busy)) {
				const [, patchErr] = await request("PATCH", `/api/session/${enc(info.id)}`, { archived: true });
				if (!patchErr) {
					archived += 1;
				}
			}
		}
		if (archived > 0) {
			listVersion += 1;
			changed.Fire();
		}
	}
	task.delay(canSetOwner ? 0.1 : 4, sweep);
	sessions.RoutedChanged.Connect(() => {
		task.delay(1, sweep);
	});

	// Live updates ------------------------------------------------------------------------------------------

	const DONE = {
		"session.execution.succeeded": true,
		"session.execution.failed": true,
		"session.execution.interrupted": true,
		"session.idle": true,
	};
	// Events that change what a list of sessions shows, and what a chat's header and pickers show.
	const LISTED = {
		"session.created": true,
		"session.archived": true,
		"session.unarchived": true,
		"session.deleted": true,
		"session.renamed": true,
		"session.metadata.updated": true,
	};
	const INFO = {
		"session.renamed": true,
		"session.metadata.updated": true,
		"session.deleted": true,
		"session.moved": true,
		"session.agent.selected": true,
		"session.model.selected": true,
	};
	server.OnEvent("session.", { allServers: true }).Connect((event) => {
		if (disposed) {
			return;
		}
		const id = model.eventSession(event.data);
		if (!id) {
			return;
		}
		if (LISTED[event.type]) {
			listVersion += 1;
			drawSoon();
		}
		const state = chats[id];
		if (!state || event.serverId !== state.server) {
			return;
		}
		state.seen = clock();
		if (event.type === "session.execution.started") {
			state.busy = true;
			drawSoon();
		} else if (DONE[event.type]) {
			state.busy = false;
			state.due = 0;
			state.completed += 1;
			state.askers = {};
			state.asks += 1;
			if (state.meta || model.readMeta(state.info)) {
				archiveAfterTurn(state);
			}
		}
		if (INFO[event.type]) {
			state.infoVersion += 1;
			drawSoon();
		}
		if (!state.messages) {
			// The first read is on its way, and this may be newer than it.
			state.again = true;
			return;
		}
		const next = feed.apply(state.messages, event, Date.now());
		if (next === feed.DRAW) {
			// A read on its way was taken before this; one more settles it. A stream's words settle themselves.
			if (state.reading && !event.type.endsWith(".delta")) {
				state.again = true;
			}
			drawSoon();
		} else if (next === feed.TAIL) {
			tailSoon(state);
		} else if (next === feed.RELOAD) {
			state.messages = undefined;
			drawSoon();
		}
	});

	// Questions and approvals: the chat they belong to, its own or one of its subagents', reads what waits.
	function asked(event) {
		const data = isTable(event.data) ? event.data : {};
		const owner = typeof data.sessionID === "string" ? data.sessionID : isTable(data.form) ? data.form.sessionID : undefined;
		if (disposed || typeof owner !== "string") {
			return;
		}
		let at = owner;
		for (let depth = 0; at && depth < 8; depth++) {
			const state = chats[at];
			if (state && state.server === event.serverId) {
				if (at !== owner) {
					state.askers[owner] = true;
				}
				state.asks += 1;
				drawSoon();
			}
			at = sessions.Get(at, event.serverId)?.parentId;
		}
	}
	server.OnEvent("permission.", { allServers: true }).Connect(asked);
	server.OnEvent("form.", { allServers: true }).Connect(asked);

	// Events were lost while the server was away: read what happened meanwhile.
	server.Connected.Connect((up) => {
		if (!up || disposed) {
			return;
		}
		listVersion += 1;
		for (const state of Object.values(chats)) {
			state.failed = undefined;
			state.asks += 1;
			if (state.messages) {
				tailSoon(state);
			}
		}
		changed.Fire();
	});

	// A fallback for when the event stream does not carry a chat: while a reply is due, read it now and then.
	task.spawn(async () => {
		while (!disposed) {
			await task.wait(POLL_SECONDS);
			if (disposed) break;
			const now = clock();
			for (const state of Object.values(chats)) {
				if (state.due > 0 && now <= state.due + POLL_SECONDS && now - state.seen > POLL_SECONDS) {
					refresh(state.id);
				}
			}
		}
	});

	// Contributions -----------------------------------------------------------------------------------------

	const api = {
		ctx,
		t,
		changed,
		chatFor,
		infoFor,
		metaFor,
		messagesFor,
		permissionsFor,
		send,
		stop,
		reply,
		start,
		attach,
		detach,
		pickAgent,
		pickModel,
		pickEffort: modelPicker.openEffort,
		variantsFor: modelPicker.variants,
		formsFor,
		answerForm,
		dismissForm,
		loadOlder,
		retry: (id) => {
			chatFor(id).failed = undefined;
			chatFor(id).infoVersion += 1;
			changed.Fire();
		},
	};
	const render = chat.create(api);

	const second = dock.create({
		ctx,
		t,
		changed,
		chatFor,
		infoFor,
		serverKey,
		sessionsList,
		refreshList: () => {
			listVersion += 1;
		},
		draftId,
		render,
	});

	ctx.AddPanel({
		id: PANEL,
		title: t("panel.title"),
		description: t("panel.description"),
		icon: "comment",
		width: 460,
		// Side chats open from the command, the + menu item and the composer pill, which fork first.
		launcher: false,
		list: (_sessionId, open) => {
			// Each untitled side chat's number comes from when it was made, not from its place in the strip, so a
			// dragged tab keeps its label.
			const entries = [];
			const ids = Array.isArray(open) ? open : Object.values(open ?? {});
			for (let i0 = 0; i0 < ids.length; i0++) {
				const id = ids[i0];
				const meta = metaFor(id);
				// Taskgraph opens a subagent here: it has no side chat metadata, so its own title
				// names the tab instead of the generic "Side chat".
				const info = infoFor(id)[0];
				entries.push({
					id,
					meta,
					infoTitle: info && typeof info.title === "string" ? info.title : "",
					created: meta ? meta.created : Infinity,
					position: i0 + 1,
				});
			}
			const ranked = [...entries];
			ranked.sort((a, b) => {
				if (a.created !== b.created) {
					return a.created < b.created ? -1 : 1;
				}
				return a.position - b.position;
			});
			const rank = {};
			for (let i0 = 0; i0 < ranked.length; i0++) {
				rank[ranked[i0].id] = i0 + 1;
			}
			const tabs = [];
			for (const entry of entries) {
				let title;
				if (entry.meta && entry.meta.asked) {
					title = model.preview(entry.meta.asked, 26);
				} else if (!entry.meta && entry.infoTitle) {
					title = model.preview(entry.infoTitle, 26);
				} else if (rank[entry.id] > 1) {
					title = t("tab.numbered", { n: rank[entry.id] });
				} else {
					title = t("tab.title");
				}
				tabs.push({ instance: entry.id, title, icon: "comment" });
			}
			return tabs;
		},
		render,
		// Closing (or discarding) a side chat tab gives the fork back to the session list.
		onClose: (props) => {
			const id = isTable(props) ? props.instance : undefined;
			if (typeof id !== "string" || id === "") {
				return;
			}
			const state = chats[id];
			const meta = state ? model.readMeta(state.info) ?? state.meta : undefined;
			if (meta) {
				giveBack(id);
			}
		},
	});

	ctx.AddCommand({
		id: "new",
		title: t("command.new"),
		description: t("command.description"),
		keywords: "side chat fork aside lateral pregunta bifurcar",
		group: t("group"),
		section: "session",
		bind: "mod+alt+s",
		requiresSession: true,
		slash: { name: "side", arguments: true },
		run: async (input) => {
			await start(undefined, input);
		},
	});

	ctx.AddCommand({
		id: "show",
		title: t("command.show"),
		description: t("command.show.description"),
		keywords: "side chat show reveal restore tabs mostrar lateral",
		group: t("group"),
		section: "session",
		bind: "mod+alt+shift+s",
		requiresSession: true,
		run: async () => {
			const routed = sessions.Routed();
			if (routed) {
				setPillHidden(routed.id, undefined);
			}
			await showAll();
		},
	});

	ctx.AddMenuItem({
		menu: "session.panel",
		id: "new",
		// Among the app's own panels, where a new tab is looked for.
		order: 25,
		title: t("menu.title"),
		icon: "comment",
		keybind: `${ctx.id}.new`,
		run: () => {
			task.spawn(() => start());
		},
	});

	// Ask in side chat from a message: forks its session and asks that message's text right away.
	addMenuItem({
		menu: "session.message",
		id: "ask-message",
		order: 90,
		title: t("menu.ask"),
		icon: "comment",
		when: (_messageId, context) =>
			isTable(context) && typeof context.sessionId === "string" && context.sessionId !== "",
		run: (_messageId, context) => {
			const sessionId = isTable(context) && typeof context.sessionId === "string" ? context.sessionId : undefined;
			const text = isTable(context) && typeof context.text === "string" ? context.text : "";
			task.spawn(() => start(sessionId, text));
		},
	});

	ctx.AddCommand({
		id: "second",
		title: t("command.second"),
		description: t("command.second.description"),
		keywords: "side by side split two projects second chat dividir dos proyectos lado segundo",
		group: t("group"),
		section: "session",
		bind: "mod+alt+d",
		run: () => second.toggle(),
	});

	ctx.AddCommand({
		id: "swap",
		title: t("dock.swap"),
		description: t("command.swap.description"),
		keywords: "swap chats second main intercambiar segundo principal",
		group: t("group"),
		section: "session",
		run: () => second.swap(),
	});

	// The second chat from the + menu, and any session from its row.
	addMenuItem({
		menu: "session.panel",
		id: "second",
		order: 26,
		title: t("command.second"),
		icon: "layout-right",
		keybind: `${ctx.id}.second`,
		run: () => second.open(),
	});
	addMenuItem({
		menu: "session.row",
		id: "open-beside",
		order: 80,
		title: t("menu.beside"),
		icon: "layout-right",
		run: (sessionId) => second.open(sessionId, sessions.Get(sessionId)?.serverId),
	});

	// Side chat from a session row: forks that session.
	addMenuItem({
		menu: "session.row",
		id: "side-chat-row",
		order: 90,
		title: t("menu.title"),
		icon: "comment",
		run: (sessionId) => {
			task.spawn(() => start(sessionId));
		},
	});

	// Side chat from the composer's + menu: forks the session the window is currently on.
	addMenuItem({
		menu: "composer.add",
		id: "side-chat-composer",
		order: 90,
		title: t("menu.title"),
		icon: "comment",
		when: () => Boolean(currentSessionId()),
		run: () => {
			task.spawn(() => start(currentSessionId()));
		},
	});

	// Hosts before 1.15 have no System:PickFileAsync: Add asks for the server path in a popover instead.
	ctx.AddPopover({
		id: "attach",
		title: t("composer.add"),
		width: 320,
		render: (view, props) => {
			const data = props.data;
			const chatId = isTable(data) && typeof data.chatId === "string" ? data.chatId : undefined;
			if (!chatId) {
				return undefined;
			}
			const state = chatFor(chatId);
			function add() {
				if (addPath(state, attachPathEditor.Text())) {
					attachPathEditor.SetText("");
					popover.Close();
				} else {
					toast.Info(t("composer.pathRequired"));
				}
			}
			// The Luau `p` padding is `pad` in the JS typings.
			return ui.col({ w: "full", pad: 12, gap: 8 }, [
				ui.field({
					editor: attachPathEditor,
					placeholder: t("composer.attachPath"),
					label: t("composer.attachPath"),
					variant: "default",
					w: "full",
					onSubmit: add,
				}),
				ui.row({ justify: "end", gap: 6 }, [
					ui.button({
						text: t("composer.addFile"),
						variant: "primary",
						size: "small",
						onPress: add,
					}),
				]),
			]);
		},
	});

	// Above the composer of a thread that has side chats: their list, to bring a closed tab back, and a new one.
	const pillSpec = {
		id: "chats",
		show: (props) => {
			const found = sideChatsOf(props.sessionId);
			if (found.length === 0 || pillHidden(props.sessionId, found.length)) {
				return undefined;
			}
			const rows = [];
			for (const entry of found) {
				const info = entry.info;
				const meta = model.readMeta(info);
				const forkId = info.id;
				rows.push({
					id: forkId,
					label: meta && meta.asked ? model.preview(meta.asked, 40) : model.preview(info.title, 40),
					icon: "comment",
					run: () => {
						openChat(props.sessionId, forkId);
					},
				});
			}
			rows.push({
				id: "new",
				label: t("pill.new"),
				icon: "plus",
				run: () => {
					task.spawn(() => start());
				},
			});
			// Hosts without the capsule's close button (contract < 1.16) put it away from the menu.
			if (!canDismissPill) {
				const count = found.length;
				rows.push({
					id: "hide",
					label: t("pill.hide"),
					icon: "close",
					run: () => {
						setPillHidden(props.sessionId, count);
					},
				});
			}
			return { label: t("pill.label", { count: found.length }), icon: "comment", rows };
		},
	};
	if (canDismissPill) {
		pillSpec.dismiss = (props) => {
			setPillHidden(props.sessionId, sideChatsOf(props.sessionId).length);
		};
	}
	void pillSpec;
	// ctx.AddComposerPill(pillSpec)  -- disabled on purpose: side chats stay in Tasks / + menu, no composer chip

	// Labels come from the catalog: redraw memoized rows when the language changes.
	i18n.Changed.Connect(() => {
		changed.Fire();
	});
});
