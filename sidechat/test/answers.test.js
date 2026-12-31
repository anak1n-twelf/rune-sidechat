const { test } = require("node:test");
const assert = require("node:assert/strict");
const answers = require("../answers.js");

const option = (value) => ({ value, label: value });
const form = {
	id: "f",
	fields: [
		{ key: "q0", type: "string", options: [option("Stripe"), option("Redsys")], custom: true },
		{ key: "q1", type: "multiselect", options: [option("Tests"), option("Logs")], custom: true },
	],
};
const [one, many] = form.fields;

test("one answer: an option and typed words replace each other", () => {
	const d = answers.create(form);
	answers.pick(d, one, "Stripe");
	answers.pick(d, one, "Redsys");
	assert.deepEqual(answers.answer(form, d), { q0: "Redsys" });
	answers.type(d, one, "PayPal ");
	assert.deepEqual(answers.answer(form, d), { q0: "PayPal" });
	answers.pick(d, one, "Stripe");
	assert.deepEqual(answers.answer(form, d), { q0: "Stripe" });
});

test("several answers: options toggle and typed words join them", () => {
	const d = answers.create(form);
	answers.pick(d, many, "Tests");
	answers.pick(d, many, "Logs");
	answers.pick(d, many, "Tests");
	answers.type(d, many, "Docs");
	assert.deepEqual(answers.answer(form, d), { q1: ["Logs", "Docs"] });
});

test("a blank form is empty and nothing optional blocks it", () => {
	const d = answers.create(form);
	assert.equal(answers.empty(form, d), true);
	assert.equal(answers.blocked(form, d), -1);
});

test("conditions hide a field and its answer", () => {
	const f = {
		id: "f",
		fields: [
			{ key: "a", type: "boolean" },
			{ key: "b", type: "string", required: true, when: [{ key: "a", op: "eq", value: true }] },
		],
	};
	const d = answers.create(f);
	assert.equal(answers.blocked(f, d), -1);
	answers.pick(d, f.fields[0], true);
	assert.equal(answers.blocked(f, d), 1);
	answers.type(d, f.fields[1], "x");
	assert.deepEqual(answers.answer(f, d), { a: true, b: "x" });
	answers.pick(d, f.fields[0], false);
	assert.deepEqual(answers.answer(f, d), { a: false });
});

test("numbers are sent as numbers, within their bounds", () => {
	const field = { key: "n", type: "integer", minimum: 1, maximum: 9 };
	const f = { id: "f", fields: [field] };
	const d = answers.create(f);
	for (const [typed, why] of [["x", "number"], ["2.5", "number"], ["0", "min"], ["10", "max"], ["4", undefined]]) {
		answers.type(d, field, typed);
		assert.equal(answers.problem(d, field), why, typed);
	}
	assert.deepEqual(answers.answer(f, d), { n: 4 });
});

test("defaults fill the draft", () => {
	const f = {
		id: "f",
		fields: [
			{ key: "a", type: "multiselect", options: [option("x")], default: ["x"] },
			{ key: "b", type: "string", default: "hola" },
			{ key: "c", type: "boolean", default: false },
		],
	};
	assert.deepEqual(answers.answer(f, answers.create(f)), { a: ["x"], b: "hola", c: false });
});
