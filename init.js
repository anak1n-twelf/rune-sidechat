// Side chat: forks the routed session into a side chat that opens beside it, drawn as a session page (timeline,
// add, the agent and model pickers, Send/Stop) with a composer of its own. The main thread keeps working and never
// sees what is asked there. Port of the opencode-sidechat Desktop GUI plugin's fork semantics.
//
// Port notes (Luau -> Psychoscript): every function that reaches `Server.RequestAsync`, `Menu.OpenAsync`,
// `System.PickFileAsync` or `task.wait` is `async` and awaited by its callers up to the handler, task or command.
// `request` returns [value, err] (the Luau multi-return); `infoFor` / `messagesFor` return [value, status].

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const model = require("./model");
const chat = require("./chat");
const picker = require("./picker");

// The instance panel that holds one tab per side chat; a tab's instance id is the fork's session id.
const PANEL = "chat";
// While a reply is due, read the side chat this often in case the event stream does not carry it.
const POLL_SECONDS = 1.5;
// Coalesces bursts of streaming events into one read.
const EVENT_COALESCE = 0.25;

const isTable = (x) => typeof x === "object" && x !== null;
// os.clock(): seconds, only compared with itself.
const clock = () => Date.now() / 1000;

module.exports = plugin.defineWindow((ctx) => {
	const i18n = ctx.GetService("I18n");
	const server = ctx.GetService("Server");
	const servers = ctx.GetService("Servers");
	const sessions = ctx.GetService("Sessions");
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
	const canPickFile = cmajor === 1 && cminor >= 15 && typeof system.PickFileAsync === "function";
	// The path field of the Add popover on hosts without a file picker.
	const attachPathEditor = ctx.CreateEditor("");

	function t(key, args) {
		return i18n.T(key, args);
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

	function chatFor(id) {
		const existing = chats[id];
		if (existing) {
			return existing;
		}
		const created = {
			id,
			version: 0,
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
		chats[id] = created;
		return created;
	}

	function enc(text) {
		return server.EncodeUri(text);
	}

	// One request; returns [the decoded answer's payload, undefined], or [undefined, why it failed].
	async function request(method, path, body) {
		const response = await server.RequestAsync(method, path, body);
		if (!response.ok) {
			let reason = response.error;
			if (!reason || reason === "") {
				reason = `${response.status} ${String(response.text ?? "").slice(0, 200)}`;
			}
			return [undefined, reason];
		}
		return [model.object(response.json), undefined];
	}

	function refresh(id) {
		const state = chatFor(id);
		state.version += 1;
		changed.Fire();
	}

	// Reads -------------------------------------------------------------------------------------------------

	// The fork's session info, safe in a render or a tab list: a cached read that redraws when it lands.
	// Returns [info, status].
	function infoFor(id) {
		const state = chatFor(id);
		const resource = server.Resource(`/api/session/${enc(id)}`, state.infoVersion);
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

	// The fork's newest messages, oldest first. A long parent is cut to the newest 100; `visibleMessages` then
	// falls back to the fork time. Returns [messages, status].
	function messagesFor(id) {
		const state = chatFor(id);
		const resource = server.Resource(`/api/session/${enc(id)}/message?limit=100&order=desc`, state.version);
		if (resource.status === "ready" && isTable(resource.json)) {
			const newest = model.items(resource.json);
			const ordered = [];
			for (let index = newest.length - 1; index >= 0; index--) {
				ordered.push(newest[index]);
			}
			state.messages = ordered;
		}
		return [state.messages ?? [], resource.status];
	}

	function permissionsFor(id) {
		const state = chatFor(id);
		const resource = server.Resource(`/api/session/${enc(id)}/permission`, state.version);
		if (resource.status === "ready") {
			return model.items(resource.json);
		}
		return [];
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

	// The server makes a side chat active for a prompt. Put it back when that turn has ended.
	function archiveAfterTurn(state) {
		if (state.archiveScheduled || disposed) {
			return;
		}
		const serverKey = servers.Current();
		state.archiveScheduled = true;
		task.delay(EVENT_COALESCE, async () => {
			state.archiveScheduled = false;
			if (disposed || state.sending || state.busy || servers.Current() !== serverKey) {
				return;
			}
			const [, err] = await request("PATCH", `/api/session/${enc(state.id)}`, { archived: true });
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
		});
		if (!err) {
			state.infoVersion += 1;
			listVersion += 1;
			changed.Fire();
		}
	}

	async function send(id, value) {
		const state = chatFor(id);
		const text = model.trim(value ?? (state.editor && state.editor.Text()) ?? "");
		const paths = state.paths;
		if ((text === "" && paths.length === 0) || state.sending) {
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
		const serverKey = servers.Current();
		const [, err] = await request("POST", `/api/session/${enc(id)}/prompt`, body);
		state.sending = false;
		if (disposed || servers.Current() !== serverKey) {
			return;
		}
		if (err) {
			if (state.editor && state.editor.Text() === "") {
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
		const [, err] = await request("POST", `/api/session/${enc(id)}/interrupt`);
		if (err) {
			toast.Show({ title: t("toast.stop"), description: err, variant: "error" });
		}
		refresh(id);
	}

	async function reply(id, requestId, decision) {
		const [, err] = await request("POST", `/api/session/${enc(id)}/permission/${enc(requestId)}/reply`, {
			decision,
		});
		if (err) {
			toast.Show({ title: t("toast.send"), description: err, variant: "error" });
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
			picked = await system.PickFileAsync({ title: t("composer.add") });
		} catch (e) {
			try {
				picked = await system.PickFileAsync(t("composer.add"));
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
	async function agentsFor() {
		const key = servers.Current() ?? "local";
		const cached = agentsByServer[key];
		if (cached) {
			return cached;
		}
		const [list, err] = await request("GET", "/api/agent");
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
		for (const agent of await agentsFor()) {
			items.push({ id: agent.id, title: capitalize(agent.id), checked: agent.id === current });
		}
		if (items.length === 0) {
			return;
		}
		const picked = await menu.OpenAsync({ anchorKey: `agent:${id}`, label: t("agent.title"), items });
		if (!picked || picked === current) {
			return;
		}
		const [, err] = await request("POST", `/api/session/${enc(id)}/agent`, { agent: picked });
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
		Forks the routed session into a side chat: the fork carries the whole conversation as context, opens beside
		it with a composer of its own, and the main thread keeps working without ever seeing it. With `question`, it
		is asked right away (`/side <question>`).
	*/
	let starting = false;
	async function start(question) {
		const routed = sessions.Routed();
		if (!routed) {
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

		const [head, headErr] = await request("GET", `/api/session/${enc(routed.id)}/message?limit=1&order=desc`);
		if (headErr) {
			return fail(headErr);
		}
		if (model.items(head).length === 0) {
			finish();
			toast.Show({ title: t("toast.empty"), description: t("toast.empty.body") });
			return;
		}
		const [fork, forkErr] = await request("POST", `/api/session/${enc(routed.id)}/fork`, {});
		if (forkErr || !isTable(fork) || typeof fork.id !== "string") {
			return fail(forkErr);
		}
		const forkId = fork.id;
		// Everything up to the fork's last message is inherited context; the tab shows what comes after.
		const [tail] = await request("GET", `/api/session/${enc(forkId)}/message?limit=1&order=desc`);
		const last = model.items(tail)[0];
		const meta = {
			parent: routed.id,
			after: last && typeof last.id === "string" ? last.id : undefined,
			created: model.now(),
		};
		const parentTitle = routed.title !== "" ? routed.title : t("session.untitled");
		const title = t("session.title", { title: model.preview(parentTitle, 60) });
		const metadata = model.withMeta(fork.metadata, meta);
		// Archived: a side chat stays out of the session list; it lives under its parent in this panel.
		const [, patchErr] = await request("PATCH", `/api/session/${enc(forkId)}`, {
			title,
			metadata,
			archived: true,
		});
		if (patchErr) {
			return fail(patchErr);
		}
		const state = chatFor(forkId);
		state.meta = meta;
		fork.title = title;
		fork.metadata = metadata;
		state.info = fork;
		listVersion += 1;
		finish();
		openChat(routed.id, forkId);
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
		Side chats made before they were archived on creation (or unarchived by hand) leave the session list again:
		once per server, archive every unarchived session that carries side chat metadata.
	*/
	const swept = {};
	async function sweep() {
		const key = servers.Current() ?? "local";
		if (disposed || swept[key] || !server.CanWrite()) {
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
	task.delay(4, sweep);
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
	server.OnEvent("session.").Connect((event) => {
		if (disposed || event.serverId !== (servers.Current() ?? "local")) {
			return;
		}
		const id = model.eventSession(event.data);
		if (!id) {
			return;
		}
		if (
			event.type === "session.created" ||
			event.type === "session.archived" ||
			event.type === "session.unarchived" ||
			event.type === "session.deleted" ||
			event.type === "session.metadata.updated"
		) {
			listVersion += 1;
			changed.Fire();
		}
		const state = chats[id];
		if (!state) {
			return;
		}
		if (event.type === "session.execution.started") {
			state.busy = true;
		} else if (DONE[event.type]) {
			state.busy = false;
			state.due = 0;
			state.completed += 1;
			if (state.meta || model.readMeta(state.info)) {
				archiveAfterTurn(state);
			}
		}
		if (event.type === "session.renamed" || event.type === "session.metadata.updated") {
			state.infoVersion += 1;
		}
		if (state.scheduled) {
			return;
		}
		state.scheduled = true;
		task.delay(EVENT_COALESCE, () => {
			state.scheduled = false;
			if (!disposed) {
				refresh(id);
			}
		});
	});

	// A fallback for when the event stream does not carry the fork: while a reply is due, read it now and then.
	task.spawn(async () => {
		while (!disposed) {
			await task.wait(POLL_SECONDS);
			if (disposed) break;
			const now = clock();
			for (const [id, state] of Object.entries(chats)) {
				if (state.due > 0 && now <= state.due + POLL_SECONDS) {
					refresh(id);
				}
			}
		}
	});

	// Contributions -----------------------------------------------------------------------------------------

	const render = chat.create({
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
			await start(input);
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
		// Last in the + / New tab list, after the app's own panels and the other plugins.
		order: 90,
		title: t("menu.title"),
		icon: "comment",
		keybind: `${ctx.id}.new`,
		run: () => {
			task.spawn(start);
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
					task.spawn(start);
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
