// What a reader answered to an agent's questions, and what the server is told. Pure: no host calls.
// A form's fields are the server's (`packages/schema/src/form.ts`): string, number, integer, boolean, multiselect
// and external, each with an optional `when` that hides it until another answer matches.

const M = {};

const isTable = (x) => typeof x === "object" && x !== null;

function create(form) {
	const draft = { step: 0, picks: {}, custom: {} };
	for (const field of form.fields ?? []) {
		if (field.default === undefined) {
			continue;
		}
		if (field.type === "multiselect") {
			draft.picks[field.key] = Array.isArray(field.default) ? field.default.slice() : [];
		} else if (hasOptions(field) || field.type === "boolean") {
			draft.picks[field.key] = [field.default];
		} else {
			draft.custom[field.key] = String(field.default);
		}
	}
	return draft;
}
M.create = create;

function hasOptions(field) {
	return Array.isArray(field.options) && field.options.length > 0;
}
M.hasOptions = hasOptions;

// A field that is typed: one without options, or one that takes an answer of the reader's own.
function takesText(field) {
	if (field.type === "number" || field.type === "integer") {
		return true;
	}
	if (field.type === "string") {
		return !hasOptions(field) || field.custom === true;
	}
	return field.type === "multiselect" && field.custom === true;
}
M.takesText = takesText;

// The answer to one field as the server takes it, undefined when it has none.
function valueOf(draft, field) {
	const picks = draft.picks[field.key] ?? [];
	const typed = String(draft.custom[field.key] ?? "").trim();
	if (field.type === "external") {
		return undefined;
	}
	if (field.type === "boolean") {
		return picks[0];
	}
	if (field.type === "number" || field.type === "integer") {
		if (typed === "") {
			return undefined;
		}
		const number = Number(typed.replace(",", "."));
		return Number.isFinite(number) ? number : undefined;
	}
	if (field.type === "multiselect") {
		const all = typed !== "" && !picks.includes(typed) ? picks.concat(typed) : picks.slice();
		return all.length > 0 ? all : undefined;
	}
	return typed !== "" ? typed : picks[0];
}
M.valueOf = valueOf;

// The fields on show: the ones whose `when` conditions hold for the answers so far.
function visible(form, draft) {
	const fields = form.fields ?? [];
	const byKey = {};
	for (const field of fields) {
		byKey[field.key] = field;
	}
	return fields.filter((field) => {
		if (field.hidden === true) {
			return false;
		}
		return (field.when ?? []).every((rule) => {
			const other = byKey[rule.key];
			const value = other ? valueOf(draft, other) : undefined;
			const same = Array.isArray(value) ? value.includes(rule.value) : value === rule.value;
			return rule.op === "neq" ? !same : same;
		});
	});
}
M.visible = visible;

// Picks an option, or takes it back in a list of several.
function pick(draft, field, value) {
	const now = draft.picks[field.key] ?? [];
	if (field.type === "multiselect") {
		draft.picks[field.key] = now.includes(value) ? now.filter((x) => x !== value) : now.concat(value);
		return;
	}
	draft.picks[field.key] = [value];
	// One answer only: the words typed before give way to the option.
	delete draft.custom[field.key];
}
M.pick = pick;

function type(draft, field, text) {
	draft.custom[field.key] = text;
	if (field.type !== "multiselect" && String(text).trim() !== "") {
		draft.picks[field.key] = [];
	}
}
M.type = type;

// Why a field cannot be sent yet: "required", "number", "min", "max", or undefined.
function problem(draft, field) {
	const value = valueOf(draft, field);
	const typed = String(draft.custom[field.key] ?? "").trim();
	if (field.type === "number" || field.type === "integer") {
		if (typed !== "" && value === undefined) {
			return "number";
		}
		if (value !== undefined && field.type === "integer" && !Number.isInteger(value)) {
			return "number";
		}
		if (value !== undefined && typeof field.minimum === "number" && value < field.minimum) {
			return "min";
		}
		if (value !== undefined && typeof field.maximum === "number" && value > field.maximum) {
			return "max";
		}
	}
	if (value === undefined) {
		return field.required === true ? "required" : undefined;
	}
	if (field.type === "multiselect") {
		if (typeof field.minItems === "number" && value.length < field.minItems) {
			return "min";
		}
		if (typeof field.maxItems === "number" && value.length > field.maxItems) {
			return "max";
		}
	}
	return undefined;
}
M.problem = problem;

// The body of the reply. Only fields on show count, and one left blank is left out.
function answer(form, draft) {
	const out = {};
	for (const field of visible(form, draft)) {
		const value = valueOf(draft, field);
		if (value !== undefined) {
			out[field.key] = value;
		}
	}
	return out;
}
M.answer = answer;

// The first field that cannot be sent, as its place among the visible ones; -1 when the form can go.
function blocked(form, draft) {
	return visible(form, draft).findIndex((field) => problem(draft, field) !== undefined);
}
M.blocked = blocked;

function empty(form, draft) {
	return Object.keys(answer(form, draft)).length === 0;
}
M.empty = empty;

M.isForm = (form) => isTable(form) && typeof form.id === "string" && Array.isArray(form.fields) && form.fields.length > 0;

module.exports = M;
