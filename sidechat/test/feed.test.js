const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const feed = require("../feed.js");

// Real events and the server's own final history, recorded from an OpenCode dev-1591 server with a fake model.
const rec = JSON.parse(fs.readFileSync(path.join(__dirname, "recording.json"), "utf8"));
const DRAWN = { user: true, assistant: true };
const words = (list) =>
	list
		.filter((m) => DRAWN[m.type])
		.map((m) => ({
			id: m.id,
			type: m.type,
			text: m.text,
			done: typeof m.time.completed === "number" || m.type === "user",
			parts: (m.content ?? []).map((p) => [p.type, p.text, p.name, p.state?.status, JSON.stringify(p.state?.input)]),
		}));

test("events alone rebuild the server's own history", () => {
	const messages = [];
	for (const event of rec.events) {
		feed.apply(messages, event, event.created);
	}
	assert.deepEqual(words(messages), words(rec.final));
});

test("a read halfway plus the remaining events ends the same, wherever the read falls", () => {
	for (let cut = 0; cut <= rec.events.length; cut++) {
		const server = [];
		for (const event of rec.events.slice(0, cut)) {
			feed.apply(server, event, event.created);
		}
		const mine = JSON.parse(JSON.stringify(server));
		// The read raced two events already seen: they arrive again.
		for (const event of rec.events.slice(Math.max(0, cut - 2))) {
			feed.apply(mine, event, event.created);
		}
		assert.deepEqual(
			words(mine).map((m) => [m.id, m.parts.map((p) => p[1])]),
			words(rec.final).map((m) => [m.id, m.parts.map((p) => p[1])]),
			`cut at ${cut}`,
		);
	}
});

test("a stream of words never asks for a read", () => {
	const messages = [{ id: "a", type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "" }] }];
	for (let i = 0; i < 1000; i++) {
		const next = feed.apply(messages, { type: "session.text.delta", data: { assistantMessageID: "a", ordinal: 0, delta: "x" } }, 2);
		assert.equal(next, feed.DRAW);
	}
	assert.equal(messages[0].content[0].text.length, 1000);
});

test("an unknown message or event asks for the newest messages, a revert for the page", () => {
	assert.equal(feed.apply([], { type: "session.text.delta", data: { assistantMessageID: "zz", delta: "x" } }, 1), feed.TAIL);
	assert.equal(feed.apply([], { type: "session.something.new", data: {} }, 1), feed.TAIL);
	assert.equal(feed.apply([], { type: "session.revert.committed", data: {} }, 1), feed.RELOAD);
	assert.equal(feed.apply([], { type: "session.viewed", data: {} }, 1), feed.NONE);
});

test("a cancelled prompt leaves the list", () => {
	const messages = [];
	const item = { type: "user", payload: { text: "hola" } };
	feed.apply(messages, { type: "session.inbox.enqueued", data: { inboxID: "m1", item } }, 1);
	assert.equal(messages.length, 1);
	feed.apply(messages, { type: "session.inbox.cancelled", data: { inboxID: "m1" } }, 1);
	assert.equal(messages.length, 0);
});

const m = (id, extra) => ({ id, type: "user", time: { created: 1 }, ...extra });

test("mergeTail replaces, appends, drops what the server dropped and reports a gap", () => {
	const ids = (list) => list && list.map((x) => x.id).join("");
	assert.equal(ids(feed.mergeTail([m("a"), m("b"), m("c")], [m("b"), m("c"), m("d")])), "abcd");
	assert.equal(ids(feed.mergeTail([m("a"), m("b"), m("x"), m("c")], [m("b"), m("c")])), "abc");
	assert.equal(ids(feed.mergeTail([m("a"), m("b"), m("n")], [m("a"), m("b")])), "abn");
	assert.equal(feed.mergeTail([m("a")], [m("y"), m("z")]), undefined);
	assert.equal(ids(feed.mergeTail([], [m("a")])), "a");
});

test("mergeTail keeps the longer words of an open reply and the server's once it ends", () => {
	const mine = [m("r", { type: "assistant", content: [{ type: "text", text: "hola mundo" }] })];
	const open = m("r", { type: "assistant", content: [{ type: "text", text: "hola" }] });
	assert.equal(feed.mergeTail(mine, [open])[0].content[0].text, "hola mundo");
	const ended = m("r", { type: "assistant", time: { created: 1, completed: 2 }, content: [{ type: "text", text: "hola" }] });
	assert.equal(feed.mergeTail(mine, [ended])[0].content[0].text, "hola");
});

test("prepend adds an older page once", () => {
	assert.deepEqual(feed.prepend([m("c")], [m("a"), m("b"), m("c")]).map((x) => x.id), ["a", "b", "c"]);
});
