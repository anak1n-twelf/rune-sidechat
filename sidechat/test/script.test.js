// A script (`execute`) shown as the calls it made.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const model = require("../model.js");

const call = (tool, input, status = "completed") => ({ tool, status, input });
const script = (toolCalls, state = {}) => ({ type: "tool", name: "execute", state: { status: "completed", input: { code: "" }, metadata: { toolCalls }, ...state } });
const kinds = (work) => work.groups.map((group) => `${group.tool}:${group.parts.length}`);

test("a finished script reads as its calls, by kind and in order", () => {
	const work = model.toolWork({ parts: [script([call("grep", { pattern: "x" }), call("edit", { filePath: "a.js" }), call("read", { filePath: "b.js" }), call("browse.navigate", {})])] });
	assert.deepEqual(kinds(work), ["explore:2", "edit:1", "other:1"]);
	assert.equal(work.parts.length, 4);
	assert.equal(work.failed, false);
});

test("a call or a script that failed marks the row; an interrupted call does not", () => {
	assert.equal(model.toolWork({ parts: [script([call("shell", {}, "error")])] }).failed, true);
	assert.equal(model.toolWork({ parts: [script([call("read", {})], { metadata: { toolCalls: [call("read", {})], error: true } })] }).failed, true);
	assert.equal(model.toolWork({ parts: [script([call("read", {}, "interrupted")])] }).failed, false);
});

test("no list keeps the plain row: running, in the background, no calls, other tools", () => {
	const plain = [
		script([call("read", {})], { status: "running" }),
		script([], { metadata: { jobID: "job_1" } }),
		script([]),
		script([call("search", { query: "edit" })]),
		{ type: "tool", name: "bash", state: { status: "completed", input: {}, metadata: { toolCalls: [call("read", {})] } } },
	];
	for (const part of plain) {
		const work = model.toolWork({ parts: [part] });
		assert.equal(work.groups, undefined);
		assert.deepEqual(work.parts, [part]);
	}
});

test("a command next to a script keeps its place", () => {
	const bash = { type: "tool", name: "bash", state: { status: "completed", input: { command: "ls" } } };
	const work = model.toolWork({ parts: [bash, script([call("read", {}), call("shell", {})])] });
	assert.deepEqual(kinds(work), ["run:2", "explore:1"]);
	assert.equal(work.parts[0], bash);
});
