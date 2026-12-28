// The second chat: a column at the window's right edge that keeps its own project and session while the main chat
// changes tab. It draws `chat.js`'s page for that session, or a list of projects to pick one from.

const ui = require("@opencode/ui");
const model = require("./model");

const MIN_W = 320;
const DEFAULT_W = 480;
// What the main chat keeps, when the window has it.
const MAIN_W = 360;
// Sessions listed under a project until its "Show more".
const SHORT = 4;

const CARD = Object.freeze({
	w: "full",
	grow: 1,
	minH: 0,
	fill: "bg-base",
	border: "border-weak",
	borderWidth: 0.5,
	radius: 10,
	clip: true,
});
const HEADER = Object.freeze({
	w: "full",
	h: 48,
	pl: 8,
	pr: 10,
	gap: 4,
	align: "center",
});
const PLACE = Object.freeze({
	role: "button",
	h: 28,
	px: 8,
	gap: 6,
	radius: 6,
	align: "center",
	grow: 1,
	shrink: true,
	minW: 0,
	hover: "surface-hover",
	press: "surface-press",
});
const PROJECT = Object.freeze({ size: 13, lineHeight: 16, color: "text-faint", noWrap: true });
const TITLE = Object.freeze({
	size: 13,
	lineHeight: 16,
	weight: "medium",
	color: "text-strong",
	truncate: true,
	noWrap: true,
	shrink: true,
	minW: 0,
});
const TILE = Object.freeze({
	w: 16,
	h: 16,
	center: true,
	radius: 4,
	fill: "surface-2",
	border: "border-base",
	borderWidth: 0.5,
});
const TILE_TEXT = Object.freeze({ size: 11, lineHeight: 14, weight: "medium", color: "text-muted" });
const GROUP = Object.freeze({ w: "full", h: 28, pl: 8, pr: 2, gap: 6, align: "center", hoverGroup: true });
const GROUP_NAME = Object.freeze({
	size: 13,
	lineHeight: 16,
	weight: "medium",
	color: "text-strong",
	truncate: true,
	shrink: true,
	minW: 0,
});
const SESSION = Object.freeze({
	w: "full",
	h: 28,
	direction: "row",
	pl: 30,
	pr: 8,
	gap: 8,
	radius: 6,
	align: "center",
	hover: "surface-hover",
	focusable: true,
});
const SESSION_NAME = Object.freeze({
	size: 13,
	lineHeight: 16,
	color: "text-base",
	truncate: true,
	grow: 1,
	shrink: true,
	minW: 0,
});
const NOTE = Object.freeze({ size: 12, lineHeight: 16, color: "text-faint", noWrap: true });
const ICON = Object.freeze({ size: 16, color: "icon-weak" });

const M = {};

/**
 * api: { ctx, t, changed, chatFor, infoFor, serverKey, sessionsList(serverKey), refreshList, draftId, render }
 * Returns { open(sessionId?, serverKey?), openDraft(directory, serverKey?), close, toggle, adopt(from, to) }.
 */
function create(api) {
	const { ctx, t, changed } = api;
	const i18n = ctx.GetService("I18n");
	const layout = ctx.GetService("Layout");
	const menu = ctx.GetService("Menu");
	const sessions = ctx.GetService("Sessions");
	const tabs = ctx.GetService("Tabs");
	const toast = ctx.GetService("Toast");
	const workspace = ctx.GetService("Workspace");

	// What the column shows, kept across restarts: { open, id?, server?, draft? (a new session's folder), width }.
	const saved = ctx.GetService("Store").Value("dock", { open: false, width: DEFAULT_W });
	// The list is on show over a chat that stays picked.
	let picking = false;
	const expanded = {};
	let expandedRev = 0;
	const search = ctx.CreateEditor("");
	let query = "";
	search.Changed.Connect((text) => {
		const next = model.trim(text).toLowerCase();
		if (next !== query) {
			query = next;
			changed.Fire();
		}
	});
	search.KeyPressed.Connect((key) => {
		if (key === "Escape") {
			leaveList();
		} else if (key === "Enter" && query !== "") {
			// The first match, as in the app's own search.
			const server = api.serverKey();
			const [all] = api.sessionsList(server);
			const first = model.groupByFolder(all, query)[0]?.sessions[0];
			if (first) {
				open(first.id, server);
			}
		}
	});
	saved.Changed.Connect(() => changed.Fire());

	function now() {
		const value = saved.Get();
		return typeof value === "object" && value !== null ? value : { open: false, width: DEFAULT_W };
	}
	function set(patch) {
		const next = { ...now(), ...patch };
		for (const key of Object.keys(next)) {
			if (next[key] === undefined) {
				delete next[key];
			}
		}
		saved.Set(next);
		changed.Fire();
	}

	// The chat the column shows, by the id `chat.js` knows it by; undefined while none is picked.
	function chatId() {
		const at = now();
		if (at.id) {
			return at.id;
		}
		return at.draft ? api.draftId(at.draft, at.server) : undefined;
	}

	function focusSoon() {
		task.delay(0.1, () => {
			const id = chatId();
			const editor = id && !picking && now().open ? api.chatFor(id).editor : undefined;
			if (editor) {
				editor.Focus();
			}
		});
	}

	function open(id, server) {
		if (typeof id === "string" && id !== "") {
			const key = server ?? api.serverKey();
			api.chatFor(id, key);
			picking = false;
			set({ open: true, id, server: key, draft: undefined });
			focusSoon();
			return;
		}
		if (!chatId()) {
			startPicking();
		}
		set({ open: true });
		focusSoon();
	}

	function openDraft(directory, server) {
		picking = false;
		set({ open: true, id: undefined, draft: directory, server: server ?? api.serverKey() });
		focusSoon();
	}

	function startPicking() {
		picking = true;
		search.SetText("");
		api.refreshList();
		task.delay(0.1, () => search.Focus());
	}

	function leaveList() {
		if (picking && chatId()) {
			picking = false;
			changed.Fire();
			focusSoon();
		}
	}

	function close() {
		set({ open: false });
	}

	function toggle() {
		if (now().open) {
			close();
		} else {
			open();
		}
	}

	// A draft became a session, on its first message.
	function adopt(from, to) {
		if (chatId() === from) {
			set({ id: to, draft: undefined });
		}
	}

	// The main chat and this one trade places.
	function swap() {
		const at = now();
		const main = sessions.Routed();
		if (!at.id || !main || main.id === at.id) {
			return;
		}
		const opened = tabs.Open({ server: at.server, sessionId: at.id });
		if (!opened) {
			toast.Show({ title: t("dock.swapFailed"), variant: "error" });
			return;
		}
		open(main.id, main.serverId);
	}

	async function pickFolder() {
		let picked;
		try {
			picked = await workspace.PickDirectoryAsync({ title: t("dock.folder") });
		} catch (e) {
			toast.Show({ title: t("dock.folderFailed"), description: String(e), variant: "error" });
			return;
		}
		if (typeof picked === "string" && picked !== "") {
			openDraft(picked);
		}
	}

	async function more(id) {
		const at = now();
		const main = sessions.Routed();
		const items = [{ id: "change", title: t("dock.change"), icon: "folder" }];
		if (at.id) {
			items.push({
				id: "swap",
				title: t("dock.swap"),
				icon: "split",
				enabled: Boolean(main && main.id !== at.id),
			});
			items.push({ id: "main", title: t("dock.main"), icon: "outline-square-arrow" });
		}
		const directory = directoryOf(id);
		if (directory) {
			items.push({ id: "new", title: t("dock.newIn", { project: model.folderName(directory) }), icon: "new-session" });
		}
		const picked = await menu.OpenAsync({ anchorKey: "sidechat-dock-more", label: t("dock.more"), align: "end", items });
		if (picked === "change") {
			startPicking();
			changed.Fire();
		} else if (picked === "swap") {
			swap();
		} else if (picked === "main") {
			tabs.Open({ server: at.server, sessionId: at.id });
			close();
		} else if (picked === "new") {
			openDraft(directory, at.server);
		}
	}

	function directoryOf(id) {
		const at = now();
		if (at.draft) {
			return at.draft;
		}
		const info = id ? api.infoFor(id)[0] : undefined;
		return model.directoryOf(info);
	}

	function ago(ms) {
		if (!ms) {
			return "";
		}
		const minutes = Math.floor((Date.now() - ms) / 60000);
		if (minutes < 1) {
			return t("dock.now");
		}
		if (minutes < 60) {
			return i18n.RelativeTime(-minutes, "minute");
		}
		if (minutes < 60 * 24) {
			return i18n.RelativeTime(-Math.floor(minutes / 60), "hour");
		}
		if (minutes < 60 * 24 * 30) {
			return i18n.RelativeTime(-Math.floor(minutes / 60 / 24), "day");
		}
		return i18n.Date(ms, "monthDay");
	}

	function button(key, icon, label, onPress, disabled) {
		return ui.iconButton({ key, icon, variant: "ghost", size: "small", w: 28, h: 28, label, help: label, disabled, onPress });
	}

	// The project's tile, as the app's tabs and session header draw one without an icon of its own.
	function avatar(directory) {
		return ui.row(TILE, [ui.text(Array.from(model.folderName(directory))[0]?.toUpperCase() ?? "", TILE_TEXT)]);
	}

	function header(id) {
		const children = [];
		if (picking || !id) {
			children.push(ui.row({ grow: 1, shrink: true, minW: 0, px: 8 }, [ui.text(t("dock.pick"), TITLE)]));
			if (id) {
				children.push(button("sidechat-dock-back", "arrow-left", t("dock.back"), leaveList));
			}
		} else {
			const info = now().id ? api.infoFor(id)[0] : undefined;
			const directory = directoryOf(id);
			const title = now().id ? (info && info.title) || t("session.untitled") : t("dock.new");
			children.push(
				ui.row(
					PLACE,
					{
						key: "sidechat-dock-place",
						label: t("dock.change"),
						help: directory || t("dock.change"),
						onPress: () => {
							startPicking();
							changed.Fire();
						},
					},
					[
						avatar(directory),
						ui.text(model.folderName(directory), PROJECT),
						ui.text("/", { size: 13, lineHeight: 16, color: "icon-weaker" }),
						ui.text(title, TITLE),
						ui.icon("chevron-down", ICON),
					],
				),
			);
			if (now().id) {
				const main = sessions.Routed();
				children.push(
					button("sidechat-dock-swap", "split", t("dock.swap"), swap, !main || main.id === id),
				);
			}
			children.push(button("sidechat-dock-more", "outline-dots", t("dock.more"), async () => more(id)));
		}
		children.push(button("sidechat-dock-close", "close", t("dock.close"), close));
		return ui.row(HEADER, children);
	}

	// The grouped list depends only on the session list and the query; a redraw for anything else reuses it.
	let groupedCache = { all: undefined, query: undefined, groups: [] };
	function groupsFor(all, query) {
		if (groupedCache.all === all && groupedCache.query === query) {
			return groupedCache.groups;
		}
		const groups = model.groupByFolder(all, query);
		groupedCache = { all: all, query: query, groups: groups };
		return groups;
	}

	function listVersion() {
		const server = api.serverKey();
		const [all, status] = api.sessionsList(server);
		const groups = groupsFor(all, query);
		const main = sessions.Routed();
		const current = now().id;
		const live = [];
		for (const group of groups) {
			const whole = expanded[group.directory] === true || query !== "";
			const shown = whole ? group.sessions : group.sessions.slice(0, SHORT);
			for (const info of shown) {
				const session = sessions.Get(info.id, server);
				live.push(info.id + ":" + (session && session.busy ? 1 : 0) + ":" + model.updatedAt(info));
			}
		}
		let locale = "";
		try {
			locale = i18n && typeof i18n.Locale === "function" ? i18n.Locale().id : "";
		} catch (e) {
			locale = "";
		}
		return [
			api.listVersion ? api.listVersion() : "",
			server,
			status,
			query,
			expandedRev,
			current ?? "",
			main ? main.id : "",
			locale,
			Math.floor(Date.now() / 60000),
			live.join(","),
		].join("|");
	}

	function list() {
		const server = api.serverKey();
		const [all, status] = api.sessionsList(server);
		const main = sessions.Routed();
		const current = now().id;
		const groups = groupsFor(all, query);
		const rows = [];
		for (const group of groups) {
			const whole = expanded[group.directory] === true || query !== "";
			const shown = whole ? group.sessions : group.sessions.slice(0, SHORT);
			rows.push(
				ui.row(GROUP, { key: `group:${group.directory}`, mt: rows.length === 0 ? 4 : 12 }, [
					avatar(group.directory),
					ui.text(group.name, GROUP_NAME),
					ui.spacer(),
					button(`new:${group.directory}`, "plus", t("dock.newIn", { project: group.name }), () =>
						openDraft(group.directory, server),
					),
				]),
			);
			for (const info of shown) {
				const live = sessions.Get(info.id, server);
				const children = [ui.text(info.title || t("session.untitled"), SESSION_NAME)];
				if (main && main.id === info.id) {
					children.push(ui.text(t("dock.isMain"), NOTE));
				} else if (live && live.busy) {
					children.push(ui.shimmer(t("dock.working"), NOTE));
				} else {
					children.push(ui.text(ago(model.updatedAt(info)), NOTE));
				}
				rows.push(
					ui.option(
						{
							...SESSION,
							key: `session:${info.id}`,
							selected: info.id === current,
							fill: info.id === current ? "surface-2" : undefined,
							label: info.title || t("session.untitled"),
							onPress: () => open(info.id, server),
						},
						children,
					),
				);
			}
			if (shown.length < group.sessions.length) {
				rows.push(
					ui.row(
						SESSION,
						{
							key: `more:${group.directory}`,
							role: "button",
							onPress: () => {
								expanded[group.directory] = true;
								expandedRev += 1;
								changed.Fire();
							},
						},
						[ui.text(t("dock.showMore", { count: group.sessions.length - shown.length }), NOTE)],
					),
				);
			}
		}
		if (rows.length === 0) {
			rows.push(
				ui.row({ key: "none", w: "full", h: 80, center: true }, [
					status === "ready" || all.length > 0
						? ui.text(t(query === "" ? "dock.none" : "model.none"), { size: 13, color: "text-muted" })
						: status === "error"
							? ui.text(t("dock.failed"), { size: 13, color: "status-danger" })
							: ui.loader(),
				]),
			);
		}
		return ui.col({ w: "full", grow: 1, minH: 0 }, [
			ui.row({ w: "full", h: 36, px: 16, gap: 8, align: "center" }, [
				ui.icon("magnifying-glass", ICON),
				ui.field({
					key: "sidechat-dock-search",
					editor: search,
					placeholder: t("dock.search"),
					label: t("dock.search"),
					variant: "bare",
					grow: 1,
					shrink: true,
					minW: 0,
					keys: query === "" ? ["Escape"] : ["Escape", "Enter"],
				}),
			]),
			ui.divider({ w: "full" }),
			ui.listbox(
				{ key: "sidechat-dock-list", w: "full", grow: 1, minH: 0, scrollY: true, focusGroup: true, gap: 1, px: 8, pb: 12 },
				rows,
			),
			ui.divider({ w: "full" }),
			ui.row({ w: "full", px: 8, py: 8 }, [
				ui.button({ text: t("dock.folder"), icon: "folder-add-left", variant: "ghost", size: "small", onPress: pickFolder }),
			]),
		]);
	}

	// The width under the pointer while the edge is dragged; saved when it is let go.
	let dragFrom;
	let dragWidth;
	function clamp(width, room) {
		return Math.round(Math.max(MIN_W, Math.min(width, Math.max(MIN_W, room - MAIN_W))));
	}

	function edge(width, room) {
		return ui.box(
			{
				key: "sidechat-dock-edge",
				pin: { left: 0, top: 0 },
				w: 8,
				h: "full",
				cursor: "col-resize",
				label: t("dock.resize"),
				onDrag: (event) => {
					if (event.phase === "down") {
						dragFrom = width;
						return;
					}
					if (dragFrom === undefined) {
						return;
					}
					if (event.phase === "move") {
						const next = clamp(dragFrom - (event.dx ?? 0), room);
						if (next !== dragWidth) {
							dragWidth = next;
							changed.Fire();
						}
						return;
					}
					const final = event.cancelled ? undefined : dragWidth;
					dragFrom = undefined;
					dragWidth = undefined;
					if (final !== undefined) {
						set({ width: final });
					} else {
						changed.Fire();
					}
				},
			},
			[],
		);
	}

	function isNarrow() {
		try {
			return layout.Narrow();
		} catch (e) {
			return false;
		}
	}

	ctx.AddSlot({
		id: "dock",
		at: "window.right",
		render: (view, props) => {
			const at = now();
			// A phone-sized window has no room for a second chat; it comes back with the room.
			if (!at.open || isNarrow()) {
				return undefined;
			}
			const room = typeof props.width === "number" && props.width > 0 ? props.width : 1200;
			const width = dragWidth ?? clamp(typeof at.width === "number" ? at.width : DEFAULT_W, room);
			const id = chatId();
			const body =
				picking || !id
					? view && typeof view.Memo === "function"
						? view.Memo("sidechat-dock-list", listVersion(), list)
						: list()
					: ui.col({ key: `sidechat-dock:${id}`, w: "full", grow: 1, minH: 0 }, [
							api.render(view, {
								instance: id,
								server: at.server,
								width: width - 8,
								height: props.height,
								sessionId: id,
								active: true,
								placement: "dock",
								onMissing: () => {
									startPicking();
									changed.Fire();
								},
							}),
						]);
			// The main chat's own card: its corners, its hairline and its room to the window's edges.
			return ui.col({ key: "sidechat-dock", w: width, h: "full", pr: 8, pb: 8 }, [
				ui.col(CARD, { label: t("dock.title") }, [header(id), body]),
				edge(width, room),
			]);
		},
	});

	return { open, openDraft, close, toggle, swap, adopt };
}
M.create = create;

module.exports = M;
