// The composer's model picker: the app's "Select model" dialog as far as a plugin can draw it. A search row over
// the catalog, providers as sections, 32 pt rows with the check before the name, and the model's efforts in a
// flyout beside its row. The host keeps its own dialog and hover intent to itself; this follows their layout,
// grouping and keyboard rules instead.
//
// Port notes: `view:Handler(fn)` is passed as the plain function. Renders stay synchronous; `apply`, `pick`,
// `open`, `openEffort` (exported) and the catalog read are async and awaited by their callers.

const ui = require("@opencode/ui");
const model = require("./model");

const DIALOG = "model";
// The efforts' flyout, opened beside a model row or the composer's effort trigger.
const EFFORT = "effort";

// The app's model dialog (`crates/opencode-ui/src/popover/mod.rs` LIST, `select-dialog.css`): 6 pt inset, 32 pt
// rows 2 apart with 6 pt corners, 8 in before the check slot and 3 after, a group's title 20 tall 16 below what
// is above it, and a 28 pt search row with its glass in a 24 pt slot.
const LIST_INSET = 6;
const ROW_H = 32;
const ROW_GAP = 2;
const ROW_RADIUS = 6;
const PAD_L = 8;
const PAD_R = 3;
const GAP = 6;
const HEADER_H = 20;
const HEADER_TOP = 16;
const SEARCH_H = 28;

// The flyout (`pickers/flyout.rs`): 160 wide, menu rows 28 tall inside its 2 pt inset, its stats 11 on 16.
const FLYOUT_W = 160;
const FLYOUT_ROW_H = 28;
const FLYOUT_PAD_L = 12;
const FLYOUT_PAD_R = 6;

const isTable = (x) => typeof x === "object" && x !== null;

// Shared styles, frozen so the host decodes them once.
const NAME = Object.freeze({
	size: 13,
	lineHeight: 16,
	color: "text-base",
	noWrap: true,
	truncate: true,
	grow: 1,
	shrink: true,
	minW: 0,
});
const EFFECT = Object.freeze({
	size: 13,
	lineHeight: 16,
	color: "text-muted",
	noWrap: true,
	truncate: true,
	shrink: true,
	minW: 0,
	maxW: 120,
});
const HEADER = Object.freeze({
	size: 12,
	lineHeight: 18,
	color: "text-faint",
	noWrap: true,
	truncate: true,
	pb: 2,
});
const EMPTY = Object.freeze({ size: 13, lineHeight: 16, color: "text-muted" });
const BADGE = Object.freeze({
	h: 16,
	px: 4,
	radius: 2,
	center: true,
	fill: "surface-2",
	border: "border-base",
	borderWidth: 0.5,
});
const BADGE_TEXT = Object.freeze({
	size: 11,
	lineHeight: 11,
	weight: "medium",
	tracking: 0.05,
	color: "text-muted",
	noWrap: true,
});
const CHECK = Object.freeze({ w: 16, h: 16, shrink: true, center: true });
const CHECK_ICON = Object.freeze({ size: 16, color: "icon-base" });
const ROW = Object.freeze({
	w: "full",
	h: ROW_H,
	pl: PAD_L,
	pr: PAD_R,
	gap: GAP,
	radius: ROW_RADIUS,
	align: "center",
	hover: "surface-hover",
	focusable: true,
});
const SEARCH_GLASS = Object.freeze({ w: 24, h: "full", pl: 8, center: true, shrink: true });
const DETAILS = Object.freeze({
	size: 11,
	lineHeight: 16,
	color: "text-muted",
	wrap: true,
});

const M = {};

// "high" reads "High", as the app capitalizes an effort.
function capitalize(text) {
	if (text === "") {
		return "";
	}
	return text.slice(0, 1).toUpperCase() + text.slice(1);
}

// A token count in the catalog's compact notation: 200K, 1M.
function compact(n) {
	const value = Math.floor(n);
	for (const unit of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
		if (value >= unit[0]) {
			return String(Math.floor(value / unit[0])) + unit[1];
		}
	}
	return String(value);
}

/**
 * deps: { ctx, t, changed, chatFor, infoFor }
 * Returns { open (async), variants, openEffort (async), mount }.
 */
function create(deps) {
	const t = deps.t;
	const changed = deps.changed;
	const ctx = deps.ctx;
	const dialog = ctx.GetService("Dialog");
	const popover = ctx.GetService("Popover");
	const models = ctx.GetService("Models");
	const server = ctx.GetService("Server");
	const servers = ctx.GetService("Servers");
	const toast = ctx.GetService("Toast");

	const state = {
		chatId: undefined,
		pending: undefined,
		// The row under the pointer: its effort and chevron show, as the app shows them on the lit row.
		lit: undefined,
		applying: false,
	};
	const search = ctx.CreateEditor("");

	// The session's model and effort, read from its info: `model = { id, providerID, variant }`. Returns [key, variant].
	function currentModel(info) {
		if (!isTable(info) || !isTable(info.model)) {
			return ["", ""];
		}
		const ref = info.model;
		const provider = typeof ref.providerID === "string" ? ref.providerID : "";
		const id = typeof ref.id === "string" ? ref.id : typeof ref.modelID === "string" ? ref.modelID : "";
		if (id === "") {
			return ["", ""];
		}
		let variant = typeof ref.variant === "string" ? ref.variant : "";
		// The server may spell the model's default effort; the picker's row for it is the empty one.
		if (variant === "default") {
			variant = "";
		}
		return [provider + ":" + id, variant];
	}

	// The server's `/api/model`: the catalog Models:List describes, with each model's effort ids. Returns [map, ok].
	async function readVariants() {
		const response = await server.RequestAsync("GET", "/api/model");
		if (!response.ok || !isTable(response.json)) {
			return [undefined, false];
		}
		const out = {};
		for (const entry of model.items(response.json)) {
			if (isTable(entry) && typeof entry.id === "string" && typeof entry.providerID === "string") {
				const variants = [];
				if (isTable(entry.variants)) {
					const list = Array.isArray(entry.variants) ? entry.variants : Object.values(entry.variants);
					for (const variant of list) {
						const id =
							typeof variant === "string"
								? variant
								: isTable(variant) && typeof variant.id === "string"
									? variant.id
									: undefined;
						// `default` is the row this picker draws for no effort; a model need not list it twice.
						if (id && id !== "" && id !== "default") {
							variants.push(id);
						}
					}
				}
				out[entry.providerID + ":" + entry.id] = variants;
			}
		}
		return [out, true];
	}

	// Each server's catalog is read once, and again after a change; what a render shows stays until the new one lands.
	const variantsByServer = {};
	const stale = {};
	let rereading = false;
	models.Changed.Connect(() => {
		for (const key of Object.keys(variantsByServer)) {
			stale[key] = true;
		}
		// The app announces several changes together.
		if (!rereading) {
			rereading = true;
			task.delay(0.5, async () => {
				rereading = false;
				await variantsFor();
			});
		}
	});
	// Reads the catalog once per server. Async: only handlers and tasks call it, never a render.
	async function variantsFor() {
		const key = servers.Current() ?? "local";
		const cached = variantsByServer[key];
		if (cached && !stale[key]) {
			return cached;
		}
		const [read, ok] = await readVariants();
		if (ok && read) {
			delete stale[key];
			variantsByServer[key] = read;
			return read;
		}
		return cached ?? {};
	}
	// What a render may read: the cache, empty until the first read lands.
	function cachedVariants() {
		return variantsByServer[servers.Current() ?? "local"] ?? {};
	}
	task.spawn(async () => {
		for (let attempt = 1; attempt <= 5; attempt++) {
			if (variantsByServer[servers.Current() ?? "local"]) {
				break;
			}
			await variantsFor();
			await task.wait(2);
		}
	});

	// The catalog as rows, in the order the app lists it so provider sections keep that order.
	function allRows() {
		const variants = cachedVariants();
		const out = [];
		for (const entry of models.List()) {
			const providerId = typeof entry.providerId === "string" ? entry.providerId : "";
			const modelId = typeof entry.modelId === "string" ? entry.modelId : "";
			if (providerId !== "" && modelId !== "") {
				const key = providerId + ":" + modelId;
				const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : modelId;
				const providerName =
					typeof entry.providerName === "string" && entry.providerName !== "" ? entry.providerName : providerId;
				const info = models.Get(providerId, modelId);
				out.push({
					key,
					providerId,
					providerName,
					modelId,
					name,
					free: entry.free === true,
					contextLimit: isTable(info) && typeof info.contextLimit === "number" ? info.contextLimit : undefined,
					variants: variants[key] ?? [],
				});
			}
		}
		return out;
	}

	function matches(row, needle) {
		if (needle === "") {
			return true;
		}
		return (
			row.name.toLowerCase().indexOf(needle) !== -1 ||
			row.providerName.toLowerCase().indexOf(needle) !== -1 ||
			row.providerId.toLowerCase().indexOf(needle) !== -1 ||
			row.modelId.toLowerCase().indexOf(needle) !== -1
		);
	}

	// Providers as sections, in the catalog's order, as the app's dialog groups them.
	function sections(rows, needle) {
		const order = [];
		const byId = {};
		for (const row of rows) {
			if (matches(row, needle)) {
				let group = byId[row.providerId];
				if (!group) {
					group = { id: row.providerId, name: row.providerName, items: [] };
					byId[row.providerId] = group;
					order.push(group);
				}
				group.items.push(row);
			}
		}
		return order;
	}

	function effortLabel(variant) {
		if (variant === "" || variant === "default") {
			return t("model.default");
		}
		return capitalize(variant);
	}

	function dismiss() {
		state.chatId = undefined;
		state.pending = undefined;
		state.lit = undefined;
		state.applying = false;
		if (search.Text() !== "") {
			search.SetText("");
		}
	}

	function closeFlyout() {
		popover.Close();
	}

	// `session.switchModel`: `{ model: { id, providerID, variant? } }`, no variant for the model's default.
	async function apply(chatId, row, variant) {
		if (state.applying) {
			return;
		}
		state.applying = true;
		changed.Fire();
		const body = { id: row.modelId, providerID: row.providerId };
		if (variant !== "") {
			body.variant = variant;
		}
		const chat = deps.chatFor(chatId);
		if (chat.draft) {
			// A new session has no id to switch yet: it starts with this model.
			chat.info.model = body;
			closeFlyout();
			dialog.Close();
			dismiss();
			changed.Fire();
			return;
		}
		let response;
		try {
			response = await server.RequestAsync(
				"POST",
				"/api/session/" + server.EncodeUri(chatId) + "/model",
				{ model: body },
				{ server: chat.server },
			);
		} catch (e) {
			response = { ok: false, error: String((e && e.message) || e) };
		}
		state.applying = false;
		if (!response.ok) {
			let reason = response.error;
			if (!reason || reason === "") {
				reason = String(response.status) + " " + String(response.text ?? "").slice(0, 200);
			}
			toast.Show({ title: t("model.failed"), description: reason, variant: "error" });
			changed.Fire();
			return;
		}
		chat.infoVersion += 1;
		changed.Fire();
		closeFlyout();
		dialog.Close();
		dismiss();
	}

	// The efforts' flyout beside `anchorKey`: Default and each effort, the one the session runs with checked,
	// then what the model is, as the app's flyout does.
	function openEffort(chatId, row, anchorKey) {
		state.chatId = chatId;
		state.pending = row.key;
		popover.Open({
			id: EFFORT,
			anchorKey,
			triggerKey: anchorKey,
			side: "right",
			align: "start",
			gap: 6,
			data: { chatId, key: row.key },
		});
	}

	// A press on a model with efforts opens them beside its row; one without picks it at its default.
	async function pick(chatId, row) {
		if (state.applying) {
			return;
		}
		if (row.variants.length > 0) {
			openEffort(chatId, row, "model:" + row.key);
		} else {
			await apply(chatId, row, "");
		}
	}

	function checkSlot(selected) {
		const children = [];
		if (selected) {
			children.push(ui.icon("check", CHECK_ICON));
		}
		return ui.box(CHECK, children);
	}

	function freeBadge() {
		return ui.row(BADGE, [ui.text(t("model.free"), BADGE_TEXT)]);
	}

	function modelRow(view, chatId, row, currentKey, currentVariant) {
		const selected = row.key === currentKey;
		const lit = state.lit === row.key || state.pending === row.key;
		const children = [checkSlot(selected), ui.text(row.name, NAME)];
		if (row.free) {
			children.push(freeBadge());
		}
		// The effort it would run with and a chevron, on the row under the pointer, as the app's lit row has.
		if (lit) {
			children.push(
				ui.row({ shrink: true, minW: 0, gap: 4, align: "center" }, [
					ui.text(effortLabel(currentVariant), EFFECT),
					ui.icon("chevron-right", { size: 16, color: "icon-weak" }),
				]),
			);
		}
		return ui.option(
			{
				key: "model:" + row.key,
				w: ROW.w,
				h: ROW.h,
				direction: "row",
				pl: ROW.pl,
				pr: ROW.pr,
				gap: ROW.gap,
				radius: ROW.radius,
				align: ROW.align,
				hover: ROW.hover,
				focusable: ROW.focusable,
				selected,
				label: selected ? row.name + ", " + t("model.selected") : row.name,
				disabled: state.applying,
				onHover: (ev) => {
					const entered = ev.entered === true;
					if (entered && state.lit !== row.key) {
						state.lit = row.key;
						changed.Fire();
					} else if (!entered && state.lit === row.key) {
						state.lit = undefined;
						changed.Fire();
					}
				},
				onPress: async () => {
					await pick(chatId, row);
				},
			},
			children,
		);
	}

	// Enter in the search field picks the first visible row; each render points this at that row.
	let searchSubmitted = undefined;

	function modelsStep(view, chatId, rows, currentKey, currentVariant) {
		const needle = model.trim(search.Text()).toLowerCase();
		const groups = sections(rows, needle);
		const children = [];
		for (const group of groups) {
			const top = children.length === 0 ? HEADER_TOP - LIST_INSET : HEADER_TOP;
			children.push(
				ui.row(
					{
						key: "group:" + group.id,
						w: "full",
						h: top + HEADER_H,
						pl: PAD_L,
						pr: PAD_R,
						pt: top,
						pb: 2,
						align: "center",
					},
					[ui.text(group.name, HEADER)],
				),
			);
			for (const row of group.items) {
				children.push(modelRow(view, chatId, row, currentKey, currentVariant));
			}
		}
		if (children.length === 0) {
			children.push(
				ui.row({ key: "model-empty", w: "full", h: 120, center: true }, [ui.text(t("model.none"), EMPTY)]),
			);
		}
		const first = groups.length > 0 && groups[0].items.length > 0 ? groups[0].items[0] : undefined;
		if (first) {
			const choice = first;
			searchSubmitted = async () => {
				await pick(chatId, choice);
			};
		} else {
			searchSubmitted = undefined;
		}
		return ui.col({ key: "models-step", w: "full", h: "full", gap: 0 }, [
			// The search row (`search_row` in the app): 6 in, a 28 pt field whose glass sits 8 into a 24 pt slot,
			// then a hairline across the surface.
			ui.col({ w: "full", pt: LIST_INSET, gap: LIST_INSET }, [
				ui.row({ w: "full", px: LIST_INSET }, [
					ui.row({ key: "model-search", h: SEARCH_H, w: "full", pr: 2, gap: 8, align: "center" }, [
						ui.row(SEARCH_GLASS, [ui.icon("magnifying-glass", { size: 16, color: "icon-weak" })]),
						ui.field({
							key: "model-search-field",
							editor: search,
							placeholder: t("model.search"),
							label: t("model.search"),
							variant: "bare",
							w: "full",
							grow: 1,
							shrink: true,
							minW: 0,
							focusDown: "model-list",
						}),
					]),
				]),
				ui.divider({ w: "full" }),
			]),
			ui.listbox(
				{
					key: "model-list",
					w: "full",
					grow: 1,
					minH: 0,
					scrollY: true,
					focusGroup: true,
					gap: ROW_GAP,
					px: LIST_INSET,
					pb: LIST_INSET,
				},
				children,
			),
		]);
	}

	// The flyout's stats under its efforts: the provider and the model's context window.
	function details(row) {
		if (!row.contextLimit) {
			return undefined;
		}
		return ui.col({ key: "effort-details", w: "full", px: FLYOUT_PAD_L + 2, py: 8 }, [
			ui.text(t("model.context", { provider: row.providerName, context: compact(row.contextLimit) }), DETAILS),
		]);
	}

	function effortRow(view, chatId, row, variant, currentKey, currentVariant) {
		const selected = row.key === currentKey && currentVariant === variant;
		const label = effortLabel(variant);
		return ui.option(
			{
				key: "effort:" + (variant === "" ? "default" : variant),
				w: "full",
				h: FLYOUT_ROW_H,
				direction: "row",
				pl: FLYOUT_PAD_L,
				pr: FLYOUT_PAD_R,
				gap: 8,
				radius: 4,
				align: "center",
				hover: "surface-hover",
				focusable: true,
				selected,
				label: selected ? label + ", " + t("model.selected") : label,
				disabled: state.applying,
				onPress: async () => {
					await apply(chatId, row, variant);
				},
			},
			[ui.row({ grow: 1, shrink: true, minW: 0 }, [ui.text(label, NAME)]), checkSlot(selected)],
		);
	}

	function renderEffort(view, props) {
		const data = props.data;
		if (!isTable(data) || typeof data.chatId !== "string" || typeof data.key !== "string") {
			return undefined;
		}
		const chatId = data.chatId;
		const info = deps.infoFor(chatId)[0];
		const [currentKey, currentVariant] = currentModel(info);
		let found = undefined;
		for (const candidate of allRows()) {
			if (candidate.key === data.key) {
				found = candidate;
				break;
			}
		}
		if (!found) {
			return undefined;
		}
		const row = found;
		const options = [""];
		for (const variant of row.variants) {
			options.push(variant);
		}
		const rows = [];
		for (const variant of options) {
			rows.push(effortRow(view, chatId, row, variant, currentKey, currentVariant));
		}
		const children = [ui.col({ w: "full", py: 2, gap: 0 }, rows)];
		const stats = details(row);
		if (stats) {
			children.push(ui.divider({ key: "effort-rule", w: "full" }));
			children.push(stats);
		}
		// The app's popover card: the host's `surface` flag is newer than this build, so the frame is ours.
		return ui.frame(
			{
				key: "effort-flyout",
				w: "full",
				fill: "bg-base",
				border: "border-weak",
				borderWidth: 0.5,
				radius: 10,
				shadow: "floating",
				clip: true,
			},
			children,
		);
	}

	function render(view, props) {
		let chatId = state.chatId;
		if (!chatId) {
			const data = props.data;
			if (isTable(data) && typeof data.chatId === "string") {
				chatId = data.chatId;
			}
		}
		if (!chatId) {
			return undefined;
		}
		const info = deps.infoFor(chatId)[0];
		const [currentKey, currentVariant] = currentModel(info);
		return modelsStep(view, chatId, allRows(), currentKey, currentVariant);
	}

	// Enter in the search field: the host fires the editor's `Submitted` for every field, not a field's `onSubmit`
	// (that one is only routed in auxiliary windows). The render keeps it pointed at the first visible row.
	search.Submitted.Connect(async () => {
		if (state.chatId && searchSubmitted) {
			await searchSubmitted();
		}
	});
	// Redraw the dialog's list as its text changes. The editor's version also moves on selection and focus, which
	// need no redraw (and would rebuild the list under the reader's keys).
	let query = "";
	search.Changed.Connect(() => {
		const text = search.Text();
		if (text !== query) {
			query = text;
			if (state.chatId) {
				changed.Fire();
			}
		}
	});

	async function open(chatId) {
		await variantsFor();
		search.SetText("");
		state.chatId = chatId;
		state.pending = undefined;
		state.lit = undefined;
		state.applying = false;
		changed.Fire();
		dialog.Open(DIALOG, { chatId });
	}

	// The composer's effort trigger: the current model's flyout beside it.
	async function openEffortFor(chatId) {
		await variantsFor();
		const info = deps.infoFor(chatId)[0];
		const key = currentModel(info)[0];
		if (key === "") {
			return;
		}
		for (const row of allRows()) {
			if (row.key === key) {
				openEffort(chatId, row, "effort:" + chatId);
				return;
			}
		}
	}

	function variants(providerId, modelId) {
		return cachedVariants()[providerId + ":" + modelId] ?? [];
	}

	function mount() {
		ctx.AddPopover({
			id: EFFORT,
			title: t("model.effort"),
			width: FLYOUT_W,
			render: renderEffort,
		});
		return ctx.AddDialog({
			id: DIALOG,
			title: t("model.pick"),
			size: "large",
			render,
			onDismiss: dismiss,
		});
	}

	return {
		open,
		variants,
		openEffort: openEffortFor,
		mount,
	};
}
M.create = create;

module.exports = M;
