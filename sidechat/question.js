// The agent's questions, in the composer's place while they wait: one question at a time, its options as rows and
// a line for an answer of the reader's own, as the session page's question dock. `answers.js` holds the rules.

const ui = require("@opencode/ui");
const answers = require("./answers");

const DOCK_W = 720;

const CARD = Object.freeze({
	w: "full",
	maxW: DOCK_W,
	fill: "bg-base",
	radius: 10,
	shadow: "raised",
});
const WORDS = Object.freeze({
	size: 13,
	lineHeight: 20,
	weight: "medium",
	color: "text-strong",
	wrap: true,
	selectable: true,
	grow: 1,
	shrink: true,
	minW: 0,
});
const ROW = Object.freeze({
	w: "full",
	direction: "row",
	px: 10,
	py: 6,
	gap: 10,
	radius: 6,
	align: "center",
	hover: "surface-hover",
	focusable: true,
});
const LABEL = Object.freeze({ size: 13, lineHeight: 20, color: "text-strong", wrap: true });
const DETAIL = Object.freeze({ size: 12, lineHeight: 20, color: "text-muted", wrap: true });
const DIGIT = Object.freeze({ w: 16, h: 16, center: true, radius: 3, fill: "surface-2" });
const DIGIT_TEXT = Object.freeze({ size: 11, lineHeight: 14, color: "text-muted" });
const PROBLEM = Object.freeze({ size: 12, lineHeight: 18, color: "status-danger", wrap: true });
// Options a digit key picks.
const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

const M = {};

/**
 * api: { ctx, t, changed, answer (async: chatId, form, body), dismiss (async: chatId, form), openUrl }
 * Returns { card(state, form), forget(formId) }.
 */
function create(api) {
	const t = api.t;
	// What was answered so far, by form id, so a tab change or a redraw loses nothing.
	const drafts = {};

	function draftFor(form) {
		const known = drafts[form.id];
		if (known) {
			return known;
		}
		const draft = answers.create(form);
		draft.editors = {};
		drafts[form.id] = draft;
		return draft;
	}

	function editorFor(form, draft, field, chatId) {
		if (draft.editors[field.key]) {
			return draft.editors[field.key];
		}
		const editor = api.ctx.CreateEditor(draft.custom[field.key] ?? "");
		draft.editors[field.key] = editor;
		editor.Changed.Connect((text) => {
			answers.type(draft, field, text);
			draft.problem = undefined;
			api.changed.Fire();
		});
		editor.KeyPressed.Connect(async (key) => {
			if (key === "Enter") {
				await advance(chatId, form, draft);
				return;
			}
			const option = editor.Text() === "" ? choices(field)[DIGITS.indexOf(key)] : undefined;
			if (option) {
				await choose(chatId, form, draft, field, option);
			}
		});
		return editor;
	}

	async function advance(chatId, form, draft) {
		if (draft.sending) {
			return;
		}
		const fields = answers.visible(form, draft);
		const field = fields[draft.step];
		if (field && answers.problem(draft, field)) {
			draft.problem = answers.problem(draft, field);
			api.changed.Fire();
			return;
		}
		if (draft.step < fields.length - 1) {
			draft.step += 1;
			draft.problem = undefined;
			api.changed.Fire();
			return;
		}
		const blocked = answers.blocked(form, draft);
		if (blocked >= 0) {
			draft.step = blocked;
			draft.problem = answers.problem(draft, fields[blocked]);
			api.changed.Fire();
			return;
		}
		if (answers.empty(form, draft)) {
			return;
		}
		draft.sending = true;
		api.changed.Fire();
		await api.answer(chatId, form, answers.answer(form, draft));
		draft.sending = false;
		api.changed.Fire();
	}

	function check(picked) {
		return ui.row(
			{
				w: 16,
				h: 16,
				center: true,
				radius: 4,
				fill: picked ? "text-strong" : "bg-base",
				border: picked ? "text-strong" : "border-base",
			},
			picked ? [ui.icon("check-small", { size: 12, color: "bg-base" })] : [],
		);
	}

	async function choose(chatId, form, draft, field, option) {
		if (draft.sending) {
			return;
		}
		const several = field.type === "multiselect";
		const editor = draft.editors[field.key];
		if (!several && editor && editor.Text() !== "") {
			editor.SetText("");
		}
		answers.pick(draft, field, option.value);
		draft.problem = undefined;
		api.changed.Fire();
		// One answer is the whole answer: go on. The last question waits for Send.
		if (!several && draft.step < answers.visible(form, draft).length - 1) {
			await advance(chatId, form, draft);
		}
	}

	function optionRow(chatId, form, draft, field, option, index) {
		const picked = (draft.picks[field.key] ?? []).includes(option.value);
		const label = option.label ?? String(option.value);
		const words = [ui.text(label, LABEL)];
		if (option.description) {
			words.push(ui.text(option.description, DETAIL));
		}
		const children = [ui.col({ grow: 1, shrink: true, minW: 0 }, words)];
		if (field.type === "multiselect") {
			children.unshift(check(picked));
		} else if (picked) {
			children.push(ui.icon("check", { size: 16, color: "icon-base" }));
		}
		if (index < DIGITS.length && !(picked && field.type !== "multiselect")) {
			children.push(ui.row(DIGIT, [ui.text(DIGITS[index], DIGIT_TEXT)]));
		}
		return ui.option(
			{
				...ROW,
				key: `option:${form.id}:${field.key}:${option.value}`,
				selected: picked,
				fill: picked ? "surface-1" : undefined,
				label,
				disabled: draft.sending === true,
				onPress: async () => {
					await choose(chatId, form, draft, field, option);
				},
			},
			children,
		);
	}

	function choices(field) {
		if (field.type === "boolean") {
			return [
				{ value: true, label: t("question.yes") },
				{ value: false, label: t("question.no") },
			];
		}
		return answers.hasOptions(field) ? field.options : [];
	}

	// Where the reader is among several questions; a mark goes to its question.
	function progress(draft, count) {
		const marks = [];
		for (let index = 0; index < count; index++) {
			marks.push(
				ui.row(
					{
						key: `step:${index}`,
						role: "button",
						h: 20,
						px: 3,
						align: "center",
						label: t("question.step", { at: index + 1, of: count }),
						help: t("question.step", { at: index + 1, of: count }),
						onPress: () => {
							draft.step = index;
							draft.problem = undefined;
							api.changed.Fire();
						},
					},
					[ui.box({ w: 14, h: 2, radius: 1, fill: index === draft.step ? "icon-base" : "border-base" }, [])],
				),
			);
		}
		return ui.row({ align: "center" }, marks);
	}

	function card(state, form) {
		const chatId = state.id;
		const fresh = !drafts[form.id];
		const draft = draftFor(form);
		const fields = answers.visible(form, draft);
		draft.step = Math.max(0, Math.min(draft.step, fields.length - 1));
		const field = fields[draft.step];
		if (!field) {
			return undefined;
		}
		const last = draft.step === fields.length - 1;
		const options = choices(field);
		const typed = answers.takesText(field);
		const editor = typed ? editorFor(form, draft, field, chatId) : undefined;
		// The card takes the composer's place, and the keyboard with it when it was there.
		if (fresh && editor && state.editor && state.editor.Focused()) {
			task.delay(0.1, () => editor.Focus());
		}
		const head = [ui.text(field.description || field.title || form.title || t("question.title"), WORDS)];
		if (fields.length > 1) {
			head.push(progress(draft, fields.length));
		}
		head.push(
			ui.iconButton({
				key: "dismiss",
				icon: "close",
				variant: "ghost",
				size: "small",
				label: t("question.dismiss"),
				help: t("question.dismiss"),
				disabled: draft.sending === true,
				onPress: async () => {
					draft.sending = true;
					api.changed.Fire();
					await api.dismiss(chatId, form);
					draft.sending = false;
					api.changed.Fire();
				},
			}),
		);
		const body = [];
		if (options.length > 0) {
			body.push(
				ui.listbox(
					{ key: `options:${form.id}:${field.key}`, w: "full", gap: 1, label: field.description ?? field.title },
					options.map((option, index) => optionRow(chatId, form, draft, field, option, index)),
				),
			);
		}
		if (field.type === "external") {
			body.push(
				ui.row({ px: 10, pb: 4 }, [
					ui.button({
						text: t("question.open"),
						icon: "square-arrow-top-right",
						variant: "neutral",
						size: "small",
						onPress: () => api.openUrl(field.url),
					}),
				]),
			);
		}
		if (draft.problem) {
			body.push(ui.row({ px: 10, pb: 4 }, [ui.text(t(`question.problem.${draft.problem}`), PROBLEM)]));
		}
		const blank = editor && editor.Text() === "";
		const foot = [
			editor
				? ui.field({
						key: `own:${form.id}:${field.key}`,
						editor,
						placeholder: field.placeholder || t(options.length > 0 ? "question.own" : "question.type"),
						label: t(options.length > 0 ? "question.own" : "question.type"),
						variant: "bare",
						grow: 1,
						shrink: true,
						minW: 0,
						keys: blank ? ["Enter", ...DIGITS.slice(0, options.length)] : ["Enter"],
						readOnly: draft.sending === true,
					})
				: ui.spacer(),
			ui.button({
				key: "next",
				text: t(last ? "question.send" : "question.next"),
				variant: last ? "contrast" : "neutral",
				size: "small",
				disabled: draft.sending === true || (last && answers.empty(form, draft)),
				onPress: async () => {
					await advance(chatId, form, draft);
				},
			}),
		];
		return ui.col({ key: `question:${form.id}`, w: "full", maxW: DOCK_W, gap: 8 }, [
			ui.col(CARD, [
				ui.row({ w: "full", pl: 16, pr: 10, pt: 8, pb: 4, gap: 8, align: "start" }, head),
				// Many options scroll inside the card, so its buttons are always in reach.
				ui.col({ w: "full", px: 6, pb: 6, gap: 4, maxH: 320, scrollY: true }, body),
			]),
			ui.row(CARD, { h: 44, pl: 16, pr: 8, gap: 8, align: "center" }, foot),
		]);
	}

	return {
		card,
		forget(formId) {
			delete drafts[formId];
		},
	};
}
M.create = create;

module.exports = M;
