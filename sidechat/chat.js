// The side chat tab draws the fork's conversation the way a session's own page draws one: the prompt as a bubble
// at the end, the reply as Markdown, activity as 28 pt rows, and under the words a footer that appears under the
// pointer with Copy, the agent, the model and how long the turn took. The composer below is the session composer's
// shape: the card, the prompt, then Add, the agent and model pickers and Send. Renders read cached server
// resources only and never yield; actions run in handlers.
//
// Port notes: `view:Handler(fn)` is passed as the plain function. The api actions (send, stop, reply, start,
// attach, pickAgent, pickModel, pickEffort) are async in init.js; their handlers here are async and await them.
// `api.infoFor` / `api.messagesFor` return [value, status] arrays (Luau multi-returns).

const ui = require("@opencode/ui");
const model = require("./model");
const question = require("./question");
const answers = require("./answers");

/**
 * Window-local state per side chat, by fork session id. Owned by init.js.
 * @typedef {{
 *   id: string, server: string, draft?: string, asks: number, askers: Record<string, boolean>, seen: number,
 *   infoVersion: number, busy?: boolean, sending: boolean, due: number, completed: number,
 *   archiveScheduled?: boolean, scheduled: boolean, reading?: boolean, again?: boolean, failed?: string,
 *   older?: string, readingOlder?: boolean, answered?: Record<string, boolean>, info: any, messages?: any[], meta?: any,
 *   editor?: any, expanded: Record<string, boolean>, paths: {name: string, mime: string, path: string}[],
 *   copied: { question?: string, answer?: string },
 * }} Chat
 */

const isTable = (x) => typeof x === "object" && x !== null;
const clock = () => Date.now() / 1000;

// The session page's measure: 744 with its 24 pt sides (696 of text), and the composer's, 12 pt wider on
// each side (opencode-ui style.rs CONTENT_W and DOCK_W).
const SESSION_W = 744;
const DOCK_W = 720;
const DOCK_SIDE = 12;
// The timeline's rhythm (rhythm.rs): around what the user did, between the agent's words and its
// activity, and between two rows of one kind.
const GAP_L = 32;
const GAP_PROMPT = 4;
const GAP_M = 20;
const GAP_S = 16;
// min(82%, 64ch) at 14 pt (style.rs BUBBLE_MAX).
const BUBBLE_MAX = 570.5;
const COPIED_SECONDS = 2;
// Under this width the model's button keeps its room for the model's name and leaves the provider out.
const PROVIDER_FROM = 560;

// Shared styles, frozen so the host decodes them once.
const ROOT = Object.freeze({ w: "full", h: "full", grow: 1, fill: "bg-base" });
const SCROLL = Object.freeze({
	w: "full",
	grow: 1,
	minH: 0,
	scrollY: true,
	stickBottom: true,
	align: "center",
});
const CONTENT = Object.freeze({ w: "full", maxW: SESSION_W, px: 24, pt: 16, pb: 32 });
const DOCK = Object.freeze({ w: "full", align: "center", px: DOCK_SIDE, pb: DOCK_SIDE, gap: 8 });
// The session composer's card (`composer.rs`): 88 tall at rest, 10 pt corners, the raised elevation.
const CARD = Object.freeze({
	w: "full",
	maxW: DOCK_W,
	minH: 88,
	radius: 10,
	shadow: "raised",
	// The effort's "Default" shows only under the pointer, as the session composer's does.
	hoverGroup: true,
});

const PROMPT = Object.freeze({ w: "full", align: "end", hoverGroup: true });
const BUBBLE = Object.freeze({
	maxW: BUBBLE_MAX,
	shrink: true,
	px: 12,
	py: 8,
	radius: 10,
	fill: "surface-2",
});
const BUBBLE_TEXT = Object.freeze({
	size: 14,
	lineHeight: 21,
	color: "text-strong",
	wrap: true,
	selectable: true,
	dir: "auto",
});
const PROMPT_FOOTER = Object.freeze({
	w: "full",
	h: 20,
	mt: 8,
	gap: 8,
	align: "center",
	revealOnHover: true,
});
const ANSWER = Object.freeze({ w: "full", hoverGroup: true });
const ANSWER_FOOTER = Object.freeze({
	h: 20,
	mt: 8,
	gap: 4,
	align: "center",
	revealOnHover: true,
});
// What the user closed or stopped: said, not alarmed about.
const QUIET = Object.freeze({ size: 12, lineHeight: 18, color: "text-muted" });
const TRIGGER = Object.freeze({
	w: "full",
	h: 28,
	gap: 6,
	align: "center",
	radius: 4,
	cursor: "pointer",
	hoverGroup: true,
});
const ROW_LABEL = Object.freeze({ size: 13, lineHeight: 16, color: "text-muted", shrink: true, minW: 0, truncate: true });
const ROW_HINT = Object.freeze({ size: 12, lineHeight: 16, color: "text-faint", shrink: true, minW: 0, truncate: true });
const ROW_ICON = Object.freeze({ size: 16, color: "icon-weak" });
const DETAIL = Object.freeze({ w: "full", pl: 12, pt: 4, gap: 6 });
const DETAIL_ROW = Object.freeze({ w: "full", h: 20, gap: 6, align: "center" });
const DETAIL_NAME = Object.freeze({ size: 13, lineHeight: 20, mono: true, color: "text-base", noWrap: true });
const META_CUT = Object.freeze({
	size: 12,
	lineHeight: 18,
	tracking: 0.05,
	color: "text-faint",
	noWrap: true,
	truncate: true,
	shrink: true,
	minW: 0,
});
const COPY = Object.freeze({
	role: "button",
	helpSide: "top",
	w: 24,
	h: 24,
	center: true,
	radius: 6,
	hover: "surface-hover",
	press: "surface-press",
});
const COPY_ICON = Object.freeze({ size: 14, color: "icon-weak" });
const TOOLBAR = Object.freeze({ w: "full", h: 44, px: 8, gap: 2, align: "center" });
const GHOST = Object.freeze({
	role: "button",
	h: 28,
	pl: 11,
	pr: 7,
	gap: 4,
	radius: 6,
	align: "center",
	hover: "surface-hover",
	press: "surface-press",
});
// The toolbar's words (`button-v2`, `style.rs` UI): 13/440, 16 tall, -0.04 tracking, tabular figures.
const GHOST_TEXT = Object.freeze({
	size: 13,
	lineHeight: 16,
	tracking: -0.04,
	tabular: true,
	color: "text-muted",
	noWrap: true,
	fadeOut: true,
	shrink: true,
	minW: 0,
});
const MODEL_TEXT = Object.freeze({ ...GHOST_TEXT, color: "text-strong" });
// The model's provider, quieter than the name (`pickers/view.rs` model_trigger, `text-faint`).
const PROVIDER_TEXT = Object.freeze({
	size: 13,
	lineHeight: 16,
	tracking: -0.04,
	tabular: true,
	color: "text-faint",
	noWrap: true,
	fadeOut: true,
	shrink: true,
	minW: 0,
});
// The `/` between provider and model (`composer.rs` slash): 6 pt of room to its ink on each side.
const SLASH_TEXT = Object.freeze({
	size: 13,
	lineHeight: 16,
	tracking: -0.04,
	color: "icon-weaker",
	noWrap: true,
	ml: 5,
	mr: 5,
});
const ADD = Object.freeze({
	role: "button",
	w: 28,
	h: 28,
	mr: 2,
	radius: 6,
	center: true,
	hover: "surface-hover",
	press: "surface-press",
});
// Send stays a solid square while the prompt is empty, only fainter, as the session composer's.
const SEND = Object.freeze({ role: "button", w: 28, h: 28, radius: 6, center: true, fill: "text-strong" });
// An attachment's card (`attachment-card.css`): 160 wide, 8 in, its name over its type 6 apart, on the hover
// overlay behind a 0.5 hairline (`composer/attachments.rs` `card`). The Luau `p` is `pad` in the JS typings.
const CHIP = Object.freeze({
	w: 160,
	pad: 8,
	gap: 6,
	radius: 6,
	fill: "surface-hover",
	border: "border-weak",
	borderWidth: 0.5,
	hoverGroup: true,
});
const CHIP_TITLE = Object.freeze({
	size: 11,
	lineHeight: 14,
	weight: "medium",
	tracking: 0.05,
	color: "text-base",
	truncate: true,
	w: "full",
});
const CHIP_TYPE = Object.freeze({ size: 11, lineHeight: 14, tracking: 0.05, color: "text-muted", truncate: true });
const CHIP_TYPE_ROW = Object.freeze({ w: "full", minH: 16, align: "center" });
// Its remove (`attachments.rs` `remove_button`): a 16 pt circle over the card's top-right corner, under the pointer.
const CHIP_REMOVE = Object.freeze({
	role: "button",
	pin: { left: 148, top: -4 },
	w: 16,
	h: 16,
	radius: 8,
	center: true,
	fill: "icon-weak",
	border: "surface-1",
	revealOnHover: true,
});
// One row that scrolls sideways instead of wrapping (`attachments.rs` `attachments-strip`).
const CHIPS = Object.freeze({ w: "full", px: 8, pt: 8, pb: 4, gap: 8, scrollX: true, align: "center" });

const M = {};

// What a row of tools draws: how many there are and where each stands.
function toolsVersion(parts) {
	let version = "";
	for (const part of parts) {
		version += `${isTable(part.state) ? part.state.status : ""},${isTable(part.state) && isTable(part.state.input) ? 1 : 0};`;
	}
	return version;
}

// The newest reply is still streaming: an assistant message after the last question, not completed yet.
function lastAssistantOpen(all) {
	for (let index = all.length - 1; index >= 0; index--) {
		const message = all[index];
		if (message.type === "assistant") {
			return !isTable(message.time) || message.time.completed === undefined || message.time.completed === null;
		} else if (message.type === "user") {
			return false;
		}
	}
	return false;
}

/**
 * A chat's field. Enter sends and Shift+Enter writes a line, as in the session composer: a field of several lines
 * would keep Enter, so it hands the key over (`keys` in the composer) and it is sent from here.
 */
function newEditor(state, api) {
	const editor = api.ctx.CreateEditor("");
	// After a plugin reload the host hands back the n-th field with its words, and chats open in another order: they
	// would be another chat's.
	if (editor.Text() !== "") {
		editor.SetText("");
	}
	let empty = true;
	// Redraw only when the field turns empty or not: the send button's state follows it.
	editor.Changed.Connect((text) => {
		const now = model.trim(text) === "";
		if (now !== empty) {
			empty = now;
			api.changed.Fire();
		}
	});
	editor.KeyPressed.Connect(async (key) => {
		if (key === "Enter") {
			await api.send(state.id);
		} else if (key === "Shift+Enter") {
			editor.Insert("\n");
		}
	});
	return editor;
}
M.newEditor = newEditor;

function joinNonEmpty(parts, separator) {
	const out = [];
	for (const part of parts) {
		if (part && part !== "") {
			out.push(part);
		}
	}
	return out.join(separator);
}

/**
 * api: { ctx, t, changed, chatFor, infoFor, metaFor, messagesFor, permissionsFor, formsFor, answerForm, dismissForm,
 *        loadOlder, retry, send, stop, reply, start, attach, detach, pickAgent, pickModel, pickEffort, variantsFor }
 * Returns the render function (view, props) => UiNode: a side chat's tab, and the second chat's column.
 */
function create(api) {
	const t = api.t;
	const i18n = api.ctx.GetService("I18n");
	const models = api.ctx.GetService("Models");
	const system = api.ctx.GetService("System");
	const theme = api.ctx.GetService("Theme");

	const questions = question.create({
		ctx: api.ctx,
		t,
		changed: api.changed,
		answer: api.answerForm,
		dismiss: api.dismissForm,
		openUrl: (url) => system.OpenExternal(url),
	});

	// Each mark's press, so a press again restarts its time.
	const presses = {};

	function markCopied(state, field, text) {
		if (field === "question") {
			state.copied.question = text;
			state.copied.answer = undefined;
		} else {
			state.copied.answer = text;
			state.copied.question = undefined;
		}
		const slot = `${state.id}/${field}`;
		const press = (presses[slot] ?? 0) + 1;
		presses[slot] = press;
		state.viewRev = (state.viewRev ?? 0) + 1;
		api.changed.Fire();
		task.delay(COPIED_SECONDS, () => {
			if (presses[slot] !== press) {
				return;
			}
			if (field === "question") {
				state.copied.question = undefined;
			} else {
				state.copied.answer = undefined;
			}
			state.viewRev = (state.viewRev ?? 0) + 1;
			api.changed.Fire();
		});
	}

	function copyButton(view, state, field, text, key) {
		const copied = field === "question" ? state.copied.question === text : state.copied.answer === text;
		const label = t(copied ? "copy.copied" : "copy.message");
		return ui.row(
			COPY,
			{
				key,
				label,
				help: label,
				helpOpen: copied,
				onPress: () => {
					system.CopyText(text);
					markCopied(state, field, text);
				},
			},
			[ui.icon(copied ? "check" : "outline-copy", COPY_ICON)],
		);
	}

	// model::capitalize: "build" reads "Build".
	function capitalize(text) {
		if (text === undefined || text === null || text === "") {
			return "";
		}
		text = String(text);
		return text.slice(0, 1).toUpperCase() + text.slice(1);
	}

	function modelName(ref) {
		if (!isTable(ref)) {
			return "";
		}
		const provider = typeof ref.providerID === "string" ? ref.providerID : "";
		const id =
			typeof ref.id === "string" && ref.id !== "" ? ref.id : typeof ref.modelID === "string" ? ref.modelID : "";
		if (id === "") {
			return "";
		}
		const info = models.Get(provider, id);
		return (isTable(info) ? info.modelName : undefined) ?? id;
	}

	// The model's button, as the session composer's (`pickers/view.rs` model_trigger): the provider
	// in text-faint, a slash, then the name. One string would paint the slash the same as the name.
	function modelLabel(ref, width) {
		if (!isTable(ref) || typeof ref.id !== "string" || ref.id === "") {
			return ui.text(t("model.unknown"), GHOST_TEXT);
		}
		const providerId = typeof ref.providerID === "string" ? ref.providerID : "";
		const info = models.Get(providerId, ref.id) ?? {};
		const name = info.modelName ?? ref.id;
		const provider =
			typeof info.providerName === "string" && info.providerName !== "" ? info.providerName : undefined;
		if (!provider || width < PROVIDER_FROM) {
			return ui.text(name, MODEL_TEXT);
		}
		return ui.row({ key: "model-label", gap: 0, shrink: true, minW: 0, align: "center" }, [
			ui.text(provider, PROVIDER_TEXT),
			ui.text("/", SLASH_TEXT),
			ui.text(name, MODEL_TEXT),
		]);
	}

	// The card's subtitle (`attachments.rs` `type_label`): PDF for a PDF, the extension otherwise, File for none.
	function typeLabel(name) {
		const baseMatch = /[^/\\]+$/.exec(name);
		const base = baseMatch ? baseMatch[0] : name;
		const extMatch = /\.([A-Za-z0-9]+)$/.exec(base);
		if (!extMatch) {
			return t("composer.fileType");
		}
		const ext = extMatch[1].toLowerCase();
		return ext === "pdf" ? "PDF" : ext.toUpperCase();
	}

	function agentName(info) {
		if (isTable(info) && typeof info.agent === "string" && info.agent !== "") {
			return capitalize(info.agent);
		}
		return capitalize("build");
	}

	// The model the next message goes to: the session's, else the one that wrote its newest reply.
	function modelOf(state, info) {
		if (isTable(info) && isTable(info.model)) {
			return info.model;
		}
		const all = state.messages ?? [];
		for (let index = all.length - 1; index >= 0; index--) {
			if (all[index].type === "assistant" && isTable(all[index].model)) {
				return all[index].model;
			}
		}
		return undefined;
	}

	function effortName(info) {
		const variant =
			isTable(info) && isTable(info.model) && typeof info.model.variant === "string" ? info.model.variant : "";
		if (variant === "" || variant === "default") {
			return t("model.default");
		}
		return capitalize(variant);
	}

	// The efforts the session's model offers (/api/model), read once per catalog by the picker.
	function effortsOf(info) {
		if (!isTable(info) || !isTable(info.model)) {
			return [];
		}
		const ref = info.model;
		const provider = typeof ref.providerID === "string" ? ref.providerID : "";
		const id = typeof ref.id === "string" ? ref.id : typeof ref.modelID === "string" ? ref.modelID : "";
		if (provider === "" || id === "") {
			return [];
		}
		return api.variantsFor(provider, id);
	}

	function metaLine(meta) {
		if (!meta) {
			return "";
		}
		return joinNonEmpty(
			[
				capitalize(meta.agent),
				modelName(meta.model),
				meta.seconds ? t("meta.seconds", { seconds: meta.seconds }) : undefined,
				meta.speed ? t("meta.speed", { speed: meta.speed }) : undefined,
			],
			" · ",
		);
	}

	// The composer's field. Editors are host-owned; make one per chat the first time it draws.
	function editorFor(state) {
		if (!state.editor) {
			state.editor = newEditor(state, api);
		}
		return state.editor;
	}

	function toggle(state, key, expanded) {
		return () => {
			state.expanded[key] = !expanded;
			state.viewRev = (state.viewRev ?? 0) + 1;
			api.changed.Fire();
		};
	}

	function toolSummary(row) {
		if (row.tool === "explore") {
			const parts = [];
			for (const entry of model.exploreCounts(row.parts)) {
				parts.push(t(`unit.${entry[0]}`, { count: entry[1] }));
			}
			return parts.join(", ");
		} else if (row.tool === "run") {
			return t("unit.command", { count: row.parts.length });
		} else if (row.tool === "edit") {
			return t("unit.edit", { count: row.parts.length });
		} else if (row.tool === "question") {
			let count = 0;
			for (const part of row.parts) {
				count += model.questionsOf(part).length;
			}
			return t("unit.question", { count });
		}
		return t("unit.tool", { count: row.parts.length });
	}

	// A bubble's widest at this pane: min(82%, 570.5), of the column inside its 24 pt sides.
	function bubbleMax(width) {
		const content = Math.max(160, width - 48);
		return Math.min(BUBBLE_MAX, Math.floor(content * 0.82));
	}

	function gapFor(previous, kind, first) {
		if (first) {
			// The column's own 16 pt top is the room over the first row (style.rs timeline_top).
			return 0;
		}
		if (previous === "user") {
			// The prompt's own footer, shown under the pointer, already takes most of the room.
			return GAP_PROMPT;
		}
		if (kind === "user") {
			return GAP_L;
		}
		if (previous === "text" && (kind === "reasoning" || kind === "tools" || kind === "note")) {
			return GAP_M;
		}
		if (kind === "text" && (previous === "reasoning" || previous === "tools" || previous === "note")) {
			return GAP_M;
		}
		return GAP_S;
	}

	function userRow(view, state, row, width, gap) {
		const footer = [];
		const moment = row.moment;
		const meta = joinNonEmpty(
			[
				row.agent ? capitalize(row.agent) : undefined,
				row.model ? modelName(row.model) : undefined,
				moment && typeof moment.created === "number" ? i18n.Date(moment.created, "time") : undefined,
			],
			" · ",
		);
		if (meta !== "") {
			footer.push(ui.text(meta, META_CUT));
		}
		footer.push(copyButton(view, state, "question", row.text, `copy-question:${state.id}`));
		return ui.col(PROMPT, { pt: gap }, [
			ui.row({ w: "full" }, [
				ui.spacer(),
				// A column, not a row: a row gives the text its one-line width, and at the bubble's widest it ran out.
				ui.col(BUBBLE, { key: "bubble", maxW: bubbleMax(width) }, [ui.text(row.text, BUBBLE_TEXT)]),
			]),
			ui.row(PROMPT_FOOTER, [ui.spacer(), ui.row({ minW: 0, shrink: true, gap: 8, align: "center" }, footer)]),
		]);
	}

	function textRow(view, state, row, gap, streaming) {
		const footer = [];
		const meta = metaLine(row.meta);
		footer.push(copyButton(view, state, "answer", row.text, `copy-answer:${state.id}`));
		if (meta !== "") {
			footer.push(ui.text(meta, META_CUT));
		}
		return ui.col(ANSWER, { pt: gap }, [
			ui.markdown({
				key: "md",
				source: row.text,
				size: 14,
				lineHeight: 22.4,
				w: "full",
				selectable: true,
				streaming,
			}),
			ui.row(ANSWER_FOOTER, [ui.row({ ml: -5, gap: 4, align: "center", shrink: true, minW: 0 }, footer)]),
		]);
	}

	function arrow(open) {
		return ui.row({ w: 16, h: 24, center: true, revealOnHover: true }, [
			ui.icon(open ? "chevron-down" : "chevron-right", ROW_ICON),
		]);
	}

	function reasoningRow(view, state, row, gap) {
		const expanded = state.expanded[row.key] === true;
		const label = row.active
			? ui.shimmer(t("timeline.thinking"), ROW_LABEL)
			: ui.text(t("timeline.thought", { seconds: row.seconds ?? 1 }), ROW_LABEL);
		const children = [ui.row(TRIGGER, { key: "trigger", onPress: toggle(state, row.key, expanded) }, [label, arrow(expanded)])];
		if (expanded && model.trim(row.text) !== "") {
			children.push(
				ui.col(DETAIL, [
					ui.markdown({ key: "thought", source: row.text, size: 13, lineHeight: 20, selectable: true, w: "full" }),
				]),
			);
		}
		return ui.col({ w: "full", pt: gap }, children);
	}

	// A script's calls shown before "and N more".
	const SCRIPT_ROWS = 8;

	function toolsRow(view, state, row, gap) {
		// What was asked and answered shows until it is folded, as on the session page.
		const expanded = state.expanded[row.key] ?? row.tool === "question";
		const { parts, groups, failed } = model.toolWork(row);
		const tense = row.active ? "active" : "done";
		// A script reads as what it did: "Explored 2 files · Edited 1 file". While the row works it keeps its plain line.
		const lines = groups && !row.active ? groups : [row];
		const verb = t(`timeline.${lines[0].tool}.${tense}`);
		const summary = lines
			.map((line, index) => (index === 0 ? "" : `${t(`timeline.${line.tool}.${tense}`)} `) + toolSummary(line))
			.join(" · ");
		const head = [row.active ? ui.shimmer(verb, ROW_LABEL) : ui.text(verb, ROW_LABEL), ui.text(summary, ROW_HINT)];
		if (failed) {
			head.push(ui.text(t("tool.error"), { size: 12, lineHeight: 16, color: "status-danger" }));
		}
		head.push(arrow(expanded));
		const children = [ui.row(TRIGGER, { key: "trigger", onPress: toggle(state, row.key, expanded) }, head)];
		if (expanded) {
			const rows = [];
			const allKey = `${row.key}:all`;
			const cut = groups && parts.length > SCRIPT_ROWS + 1 && state.expanded[allKey] !== true;
			const shown = cut ? parts.slice(0, SCRIPT_ROWS) : parts;
			for (let i0 = 0; i0 < shown.length; i0++) {
				const part = shown[i0];
				if (row.tool === "question") {
					for (const entry of model.questionsOf(part)) {
						rows.push(
							ui.col({ key: `question:${i0}:${rows.length}`, w: "full", gap: 2 }, [
								ui.text(entry.question, { size: 13, lineHeight: 20, color: "text-muted", wrap: true }),
								ui.text(entry.answer || t("question.unanswered"), {
									size: 13,
									lineHeight: 20,
									color: entry.answer ? "text-strong" : "text-faint",
									wrap: true,
									selectable: true,
								}),
							]),
						);
					}
					continue;
				}
				const input = isTable(part.state) ? part.state.input : undefined;
				const errored = isTable(part.state) && part.state.status === "error";
				rows.push(
					ui.row(DETAIL_ROW, { key: `part:${i0 + 1}` }, [
						ui.text(model.toolLabel(part.name ?? ""), DETAIL_NAME, {
							color: errored ? "status-danger" : "text-base",
						}),
						ui.text(model.toolHint(input), ROW_HINT),
					]),
				);
			}
			if (cut) {
				rows.push(
					ui.row(DETAIL_ROW, { key: "more", cursor: "pointer", onPress: toggle(state, allKey, false) }, [
						ui.text(t("timeline.more", { count: parts.length - SCRIPT_ROWS }), ROW_HINT),
					]),
				);
			}
			children.push(ui.col(DETAIL, rows));
		}
		return ui.col({ w: "full", pt: gap }, children);
	}

	function rowNode(view, state, row, width, gap, streaming) {
		const kind = row.kind;
		if (kind === "user") {
			return userRow(view, state, row, width, gap);
		} else if (kind === "text") {
			return textRow(view, state, row, gap, streaming);
		} else if (kind === "reasoning") {
			return reasoningRow(view, state, row, gap);
		} else if (kind === "tools") {
			return toolsRow(view, state, row, gap);
		} else if (kind === "dismissed") {
			return ui.row({ w: "full", pt: gap, justify: "end" }, [ui.text(t("question.dismissed"), QUIET)]);
		} else if (kind === "interrupted") {
			return ui.row({ w: "full", pt: gap }, [ui.text(t("timeline.interrupted"), QUIET)]);
		} else if (kind === "error") {
			return ui.text(row.text, {
				size: 13,
				lineHeight: 19.5,
				color: "status-danger",
				selectable: true,
				wrap: true,
				pt: gap,
			});
		}
		// A shell command or a synthetic note.
		if (row.shell) {
			return ui.text("$ " + row.text, {
				size: 13,
				lineHeight: 20,
				mono: true,
				color: "text-base",
				truncate: true,
				pt: gap,
			});
		}
		return ui.text(model.preview(row.text, 200), {
			size: 13,
			lineHeight: 20,
			color: "text-muted",
			wrap: true,
			pt: gap,
		});
	}

	function approvals(view, id, permissions) {
		if (permissions.length === 0) {
			return undefined;
		}
		const cards = [];
		for (const request of permissions) {
			const requestId = request.id;
			const resources = Array.isArray(request.resources) ? request.resources.join(", ") : "";
			const detail = joinNonEmpty([request.action, resources], ": ");
			cards.push(
				ui.frame(
					{
						key: requestId,
						w: "full",
						maxW: DOCK_W,
						fill: "surface-1",
						border: "status-warning",
						radius: 10,
						pad: 12,
						gap: 6,
					},
					[
						ui.row({ gap: 6, align: "center" }, [
							ui.icon("shield", { size: 14, color: "status-warning" }),
							ui.text(t("approval.title"), {
								size: 13,
								lineHeight: 16,
								weight: "medium",
								color: "text-strong",
							}),
						]),
						ui.text(model.preview(request.message ? request.message : detail, 240), {
							size: 13,
							lineHeight: 20,
							color: "text-muted",
							wrap: true,
						}),
						ui.row({ gap: 6, wrap: true }, [
							ui.button({
								text: t("approval.once"),
								variant: "primary",
								size: "small",
								onPress: async () => {
									await api.reply(id, request, "once");
								},
							}),
							ui.button({
								text: t("approval.always"),
								variant: "neutral",
								size: "small",
								onPress: async () => {
									await api.reply(id, request, "always");
								},
							}),
							ui.button({
								text: t("approval.reject"),
								variant: "ghost",
								size: "small",
								onPress: async () => {
									await api.reply(id, request, "reject");
								},
							}),
						]),
					],
				),
			);
		}
		return ui.col({ w: "full", gap: 8 }, cards);
	}

	function placeholder(titleKey, body, action) {
		return ui.col(
			{
				w: "full",
				h: "full",
				grow: 1,
				gap: 8,
				align: "center",
				pt: 48,
				px: 24,
			},
			[
				ui.icon("comment", { size: 20, color: "icon-weak" }),
				ui.text(t(titleKey), {
					size: 14,
					lineHeight: 20,
					weight: "medium",
					color: "text-strong",
					textAlign: "center",
				}),
				ui.text(body, {
					size: 13,
					lineHeight: 19.5,
					color: "text-muted",
					textAlign: "center",
					wrap: true,
					maxW: 360,
				}),
				ui.button({
					text: action ? action.text : t("missing.new"),
					icon: action ? action.icon : "plus",
					variant: "neutral",
					size: "small",
					onPress: async () => {
						await (action ? action.run() : api.start());
					},
				}),
			],
		);
	}

	function attachmentsRow(view, state) {
		if (state.paths.length === 0) {
			return undefined;
		}
		const chips = [];
		for (let i0 = 0; i0 < state.paths.length; i0++) {
			const path = state.paths[i0];
			// 1-based like the Luau: keys and `api.detach` take the 1-based position.
			const index = i0 + 1;
			const remove = t("composer.remove", { name: path.name });
			chips.push(
				ui.box(CHIP, { key: `path:${index}`, help: path.path, helpSide: "top" }, [
					ui.text(path.name, CHIP_TITLE),
					ui.row(CHIP_TYPE_ROW, [ui.text(typeLabel(path.name), CHIP_TYPE)]),
					ui.row(
						CHIP_REMOVE,
						{
							key: `remove:${index}`,
							label: remove,
							help: remove,
							onPress: () => {
								api.detach(state.id, index);
							},
						},
						[ui.icon("close", { size: 12, color: "text-on-accent" })],
					),
				]),
			);
		}
		return ui.row(CHIPS, chips);
	}

	function composer(view, state, info, running, width) {
		const editor = editorFor(state);
		const draftEmpty = model.trim(editor.Text()) === "";
		let action;
		if (running && draftEmpty) {
			action = ui.row(
				SEND,
				{
					key: "stop",
					label: t("composer.stop"),
					help: t("composer.stop"),
					onPress: async () => {
						await api.stop(state.id);
					},
				},
				[ui.icon("stop", { size: 16, color: "bg-base" })],
			);
		} else {
			const off = (draftEmpty && state.paths.length === 0) || state.sending;
			action = ui.row(
				SEND,
				{
					key: "send",
					label: t("composer.send"),
					help: t("composer.send"),
					opacity: off ? 0.35 : 1,
					disabled: off,
					onPress: async () => {
						await api.send(state.id);
					},
				},
				[ui.icon("arrow-up", { size: 16, color: "bg-base" })],
			);
		}
		const children = [];
		const chips = attachmentsRow(view, state);
		if (chips) {
			children.push(chips);
		}
		// The prompt, in the session composer's box (`composer.rs` editor-pad): bare so the card is
		// the only surface, 16 in from the start, 16 above and 8 below.
		// A follow-up reads differently while a turn is still running, as the session composer does.
		children.push(
			ui.field({
				key: `field:${state.id}`,
				editor,
				placeholder: t(running ? "composer.placeholder.followUp" : "composer.placeholder"),
				label: t("composer.label"),
				variant: "bare",
				dir: "auto",
				w: "full",
				minH: 44,
				pl: 16,
				pr: 12,
				pt: 16,
				pb: 8,
				multiline: true,
				maxH: 240,
				keys: ["Enter", "Shift+Enter"],
				readOnly: state.sending,
				onSubmit: async (ev) => {
					await api.send(state.id, ev.text);
				},
			}),
		);
		const tools = [
			ui.row(
				ADD,
				{
					key: "add:" + state.id,
					label: t("composer.add"),
					help: t("composer.add"),
					onPress: async () => {
						await api.attach(state.id);
					},
				},
				[ui.icon("plus", { size: 16, color: "icon-weak" })],
			),
			ui.row(
				GHOST,
				{
					key: "agent:" + state.id,
					label: t("agent.title"),
					help: t("agent.title"),
					onPress: async () => {
						await api.pickAgent(state.id);
					},
				},
				[ui.text(agentName(info), GHOST_TEXT), ui.icon("chevron-down", ROW_ICON)],
			),
			ui.row(
				GHOST,
				{
					key: "model:" + state.id,
					label: t("model.title"),
					help: t("model.title"),
					shrink: true,
					minW: 0,
					onPress: async () => {
						await api.pickModel(state.id);
					},
				},
				[modelLabel(modelOf(state, info), width), ui.icon("chevron-down", ROW_ICON)],
			),
		];
		// The effort's trigger, after the model's (pickers/view.rs triggers): only for a model that has efforts,
		// and Default, the absence of a choice, only under the pointer as the session composer shows it.
		if (effortsOf(info).length > 0) {
			let trigger = ui.row(
				GHOST,
				{
					key: "effort:" + state.id,
					label: t("model.effort"),
					help: t("model.effort"),
					shrink: true,
					minW: 0,
					onPress: async () => {
						await api.pickEffort(state.id);
					},
				},
				[ui.text(effortName(info), GHOST_TEXT), ui.icon("chevron-down", ROW_ICON)],
			);
			if (effortName(info) === t("model.default")) {
				trigger = ui.row({ key: "effort-slot:" + state.id, revealOnHover: true, shrink: true, minW: 0 }, [trigger]);
			}
			tools.push(trigger);
		}
		tools.push(ui.spacer());
		tools.push(action);
		children.push(ui.row(TOOLBAR, tools));
		// Empty space on the card — its padding, the strip's gutter, the toolbar's spacer — puts the keyboard in the
		// prompt, as the session composer does (`editor.tsx` `preserve_focus_on_press`, `field-focus.tsx`).
		return ui.frame(
			CARD,
			{
				// `style.rs` base_composer_fill: a raised layer in dark, the page's own in light.
				fill: theme.IsDark() ? "surface-1" : "bg-base",
				onPress: () => {
					editor.Focus();
				},
			},
			children,
		);
	}

	// The timeline projection (visible messages, rows, positions, sizes) changes only when the messages, the
	// fork metadata or the running flag change. Cached on the chat state so a redraw for anything else (a copy
	// mark, a permission, streaming in another chat) does not re-project the whole history.
	function projectionFor(state, all, meta, running) {
		const rev = state.messagesRev;
		const metaKey = meta
			? `${meta.parent}|${meta.after ?? ""}|${meta.created}|${meta.asked ?? ""}`
			: "";
		const cached = state.projection;
		if (
			rev !== undefined &&
			cached &&
			cached.rev === rev &&
			cached.all === all &&
			cached.metaKey === metaKey &&
			cached.running === running
		) {
			return cached;
		}
		const visible = model.visibleMessages(all, meta);
		const rows = model.buildRows(visible.messages, running);
		const positions = {};
		const sizes = new Array(rows.length);
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			positions[row.key] = i;
			sizes[i] = row.kind === "tools" ? toolsVersion(row.parts) : typeof row.text === "string" ? row.text.length : 0;
		}
		const projection = {
			rev: rev,
			all: all,
			metaKey: metaKey,
			running: running,
			visible: visible,
			rows: rows,
			positions: positions,
			sizes: sizes,
			versions: undefined,
		};
		if (rev !== undefined) {
			state.projection = projection;
		}
		return projection;
	}

	// The per-row version strings ui.each compares. Built once per projection and view state, not on every redraw.
	function versionsFor(state, projection, running, widthBucket, lang) {
		const viewRev = state.viewRev ?? 0;
		const cached = projection.versions;
		if (
			cached &&
			cached.viewRev === viewRev &&
			cached.running === running &&
			cached.widthBucket === widthBucket &&
			cached.lang === lang
		) {
			return cached.list;
		}
		const rows = projection.rows;
		const lastIndex = rows.length - 1;
		const list = new Array(rows.length);
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			const seconds = row.meta ? row.meta.seconds : row.seconds ? row.seconds : 0;
			const streaming = running && i === lastIndex;
			const copied =
				row.kind === "user"
					? state.copied.question === row.text
					: row.kind === "text"
						? state.copied.answer === row.text
						: false;
			const at = row.moment && typeof row.moment.created === "number" ? row.moment.created : 0;
			list[i] = `${projection.sizes[i]}|${row.active}|${seconds}|${at}|${state.expanded[row.key]}|${state.expanded[`${row.key}:all`]}|${streaming}|${copied}|${widthBucket}|${lang}`;
		}
		projection.versions = { viewRev, running, widthBucket, lang, list };
		return list;
	}

	return function (view, props) {
		const id = props.instance;
		if (!id || id === "") {
			// A narrow window's drawer, or a tab without a side chat behind it.
			return placeholder("nochat.title", t("nochat.body"));
		}
		const state = api.chatFor(id);
		const [info, infoStatus] = api.infoFor(id);
		if (infoStatus === "error" && !info) {
			return props.onMissing
				? placeholder("dock.missing", t("dock.missing.body"), {
						text: t("dock.change"),
						icon: "folder",
						run: props.onMissing,
					})
				: placeholder("missing.title", t("missing.body"));
		}
		const meta = model.readMeta(info) ?? state.meta;
		const all = api.messagesFor(id);
		if (state.failed && !state.messages) {
			return placeholder("timeline.failed", state.failed, {
				text: t("timeline.retry"),
				icon: "refresh",
				run: () => api.retry(id),
			});
		}
		const loaded = state.messages !== undefined && state.messages !== null;

		const open = lastAssistantOpen(all);
		// An end event can be missed: once the newest reply completed and none is due, the turn is over.
		if (state.busy && !open && loaded && state.due > 0 && clock() > state.due) {
			state.busy = false;
		}
		const running = state.sending || state.busy === true || open;
		const projection = projectionFor(state, all, meta, running);
		const visible = projection.visible;
		const rows = projection.rows;
		const permissions = api.permissionsFor(id);
		const form = api.formsFor(id).find(answers.isForm);
		const width = props.width;
		const lang = t("tab.title");

		// Timeline.
		const body = [];
		if (state.draft) {
			body.push(
				ui.text(t("dock.draft", { project: model.folderName(state.draft) }), {
					key: "draft",
					size: 13,
					lineHeight: 20,
					color: "text-muted",
					wrap: true,
				}),
			);
		}
		if (meta && loaded && rows.length === 0 && !running) {
			body.push(
				ui.text(t("fork.empty"), { key: "fork", size: 13, lineHeight: 20, color: "text-muted", wrap: true }),
			);
		}
		// A side chat stops at its fork: what is older belongs to the chat it came from.
		if (loaded && state.older && !(meta && visible.messages.length < all.length)) {
			body.push(
				ui.row({ key: "older", w: "full", justify: "center", pb: 16 }, [
					ui.button({
						text: t("timeline.older"),
						variant: "ghost",
						size: "small",
						disabled: state.readingOlder === true,
						onPress: async () => {
							await api.loadOlder(id);
						},
					}),
				]),
			);
		}
		if (!loaded) {
			body.push(ui.row({ key: "loading", justify: "center", py: 16 }, [ui.loader()]));
		}
		// Positions by key, 0-based: ui.each's own index base is not relied on.
		const positions = projection.positions;
		const lastIndex = rows.length - 1;
		const versions = versionsFor(state, projection, running, Math.floor(width / 40), lang);
		const built = ui.each(
			rows,
			"key",
			(row) => versions[positions[row.key]],
			(row) => {
				const index = positions[row.key];
				const streaming = running && index === lastIndex && row.kind === "text";
				const gap = gapFor(index > 0 ? rows[index - 1].kind : undefined, row.kind, index === 0);
				return rowNode(view, state, row, width, gap, streaming);
			},
		);
		for (const node of built) {
			body.push(node);
		}
		// Between the question and the first streamed part, the timeline's own "Thinking" line.
		const last = rows[rows.length - 1];
		const waiting =
			(running || form) &&
			(last === undefined ||
				last.kind === "user" ||
				// Words on their way speak for themselves.
				(!(last.kind === "text" && open) && last.kind !== "reasoning" && !(last.kind === "tools" && last.active)));
		if (waiting) {
			body.push(
				ui.row({ key: "waiting", pt: last ? (last.kind === "user" ? GAP_PROMPT : GAP_S) : 0 }, [
					ui.shimmer(t(form ? "question.waiting" : "timeline.thinking"), { size: 13, lineHeight: 16, color: "text-muted" }),
				]),
			);
		}

		const dock = [];
		const cards = approvals(view, id, permissions);
		if (cards) {
			dock.push(cards);
		}
		// The agent waits for these answers, so they take the composer's place until they are given.
		const card = form ? questions.card(state, form) : undefined;
		dock.push(card ?? composer(view, state, info, running, width));
		const children = [ui.col(SCROLL, [ui.col(CONTENT, body)]), ui.col(DOCK, dock)];
		return ui.col(ROOT, children);
	};
}
M.create = create;

module.exports = M;
