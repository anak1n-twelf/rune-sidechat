// The side chat timeline: a redraw that changes nothing reuses the projection and the row versions.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

let nodes = 0;
let builds = 0;
const eachCache = new Map();
const isNode = (v) => v != null && typeof v === "object" && typeof v.type === "string" && Array.isArray(v.children);
const mkNode = (type, args) => ({
	type: String(type),
	text: typeof args[0] === "string" ? args[0] : undefined,
	props: Object.assign({}, ...args.filter((a) => a != null && typeof a === "object" && !Array.isArray(a) && !isNode(a))),
	children: [...args.filter(isNode), ...args.filter((a) => Array.isArray(a)).flat(2).filter(isNode)],
});
const ui = new Proxy(
	{},
	{
		get(_, type) {
			if (type === "each") {
				return (items, key, version, build) => {
					const out = [];
					for (let i = 0; i < items.length; i++) {
						const item = items[i];
						const k = typeof key === "function" ? key(item, i) : item[key];
						const v = typeof version === "function" ? version(item, i) : item[version];
						const prev = eachCache.get(k);
						if (prev && prev.v === v) {
							out.push(prev.node);
						} else {
							builds += 1;
							nodes += 1;
							const node = build(item, i);
							eachCache.set(k, { v, node });
							out.push(node);
						}
					}
					return out;
				};
			}
			return (...args) => {
				nodes += 1;
				return mkNode(type, args);
			};
		},
	},
);

const origLoad = Module._load;
Module._load = function (request, ...rest) {
	if (request === "@opencode/ui") return ui;
	if (request === "@opencode/plugin") return { defineWindow: (s) => s };
	if (request === "./call/plugin") return null;
	return origLoad.call(this, request, ...rest);
};
globalThis.task = { spawn: (f) => Promise.resolve().then(f), delay: () => ({ cancel() {} }), wait: () => Promise.resolve(), cancel() {} };

function signal() {
	let v = 0;
	const all = new Set();
	return {
		Connect: (fn) => (all.add(fn), { Disconnect: () => all.delete(fn) }),
		Fire: (...a) => {
			v += 1;
			[...all].forEach((f) => f(...a));
		},
		Version: () => v,
	};
}
function editor(initial = "") {
	let text = initial;
	let v = 0;
	const changed = signal();
	const submitted = signal();
	const keyp = signal();
	return {
		Text: () => text,
		SetText: (t) => {
			text = t;
			v += 1;
			changed.Fire(t);
		},
		Version: () => v,
		Changed: changed,
		Submitted: submitted,
		KeyPressed: keyp,
		Focus() {},
		Insert() {},
	};
}

const root = path.join(__dirname, "..");
const chat = require(path.join(root, "chat.js"));
const services = {
	I18n: { T: (k, a) => k + (a ? JSON.stringify(a) : ""), Date: () => "", Locale: () => ({ id: "en" }), Changed: signal() },
	Models: { Get: (p, id) => ({ modelName: id, providerName: p, contextLimit: 128000 }), List: () => [], Changed: signal() },
	System: { OpenExternal() {}, CopyText() {} },
	Theme: { IsDark: () => true, Changed: signal() },
	Dialog: { Open() {}, Close() {} },
	Popover: { Open() {}, Close() {} },
	Layout: { Narrow: () => false },
};
const ctx = { id: "sidechat", contract: "1.22", CreateSignal: signal, CreateEditor: editor, GetService: (n) => services[n], Disposing: signal() };
const info = { id: "ses_x", title: "Test", agent: "build", model: { id: "gpt", providerID: "openai" }, location: { directory: "D:/proj" } };

function makeChat() {
	const state = {
		id: "ses_x",
		server: "local",
		expanded: {},
		copied: {},
		paths: [],
		asks: 0,
		infoVersion: 0,
		info,
		messages: [
			{ id: "u1", type: "user", text: "Question one", time: { created: 1700000000000 }, agent: "build", model: { id: "gpt", providerID: "openai" } },
			{
				id: "a1",
				type: "assistant",
				agent: "build",
				model: { id: "gpt", providerID: "openai" },
				time: { created: 1700000000001, completed: 1700000005000 },
				content: [{ type: "text", text: "Answer one" }],
			},
		],
		messagesRev: 1,
		viewRev: 0,
	};
	const changed = signal();
	const api = {
		ctx,
		t: (k, a) => k + (a ? JSON.stringify(a) : ""),
		changed,
		chatFor: () => state,
		infoFor: () => [info, "ready"],
		messagesFor: () => state.messages,
		permissionsFor: () => [],
		formsFor: () => [],
		answerForm() {},
		dismissForm() {},
		loadOlder: async () => {},
		retry() {},
		send: async () => {},
		stop: async () => {},
		reply: async () => {},
		start: async () => {},
		attach: async () => {},
		detach() {},
		pickAgent: async () => {},
		pickModel: async () => {},
		pickEffort: async () => {},
		variantsFor: () => [],
	};
	const render = chat.create(api);
	const view = { Handler: (f) => f, Memo: (k, v, b) => b(), dark: true };
	return { state, render, view };
}

test("a redraw with nothing changed builds no rows", () => {
	const { render, view } = makeChat();
	eachCache.clear();
	render(view, { instance: "ses_x", width: 720, active: true });
	builds = 0;
	render(view, { instance: "ses_x", width: 720, active: true });
	assert.equal(builds, 0);
});

test("a streaming delta rebuilds only the row it changed", () => {
	const { state, render, view } = makeChat();
	eachCache.clear();
	render(view, { instance: "ses_x", width: 720, active: true });
	state.messages[1].content[0].text += " more";
	state.messagesRev += 1;
	builds = 0;
	render(view, { instance: "ses_x", width: 720, active: true });
	assert.equal(builds, 1);
});

test("expanding a tool row or marking a copy changes that row's version", () => {
	const { state, render, view } = makeChat();
	state.messages[1].content.push({
		type: "tool",
		id: "t1",
		name: "read",
		state: { status: "completed", input: { filePath: "src/a.ts" } },
		time: { created: 1700000000002, completed: 1700000003000 },
	});
	state.messagesRev += 1;
	eachCache.clear();
	render(view, { instance: "ses_x", width: 720, active: true });
	builds = 0;
	state.expanded["a1:2"] = true;
	state.viewRev += 1;
	render(view, { instance: "ses_x", width: 720, active: true });
	assert.equal(builds, 1);
	builds = 0;
	state.copied.question = "Question one";
	state.viewRev += 1;
	render(view, { instance: "ses_x", width: 720, active: true });
	assert.equal(builds, 1);
});

test("showing every call of a long script redraws its row with all of them", () => {
	const { state, render, view } = makeChat();
	const toolCalls = Array.from({ length: 12 }, (_, i) => ({ tool: "read", status: "completed", input: { path: `f${i}.js` } }));
	state.messages[1].content.push({ type: "tool", id: "t1", name: "execute", state: { status: "completed", input: { code: "" }, metadata: { toolCalls } } });
	state.messagesRev += 1;
	eachCache.clear();
	const count = () => JSON.stringify(eachCache.get("a1:2").node).match(/"f\d+\.js"/g).length;
	state.expanded["a1:2"] = true;
	render(view, { instance: "ses_x", width: 720, active: true });
	assert.equal(count(), 8);
	state.expanded["a1:2:all"] = true;
	state.viewRev += 1;
	render(view, { instance: "ses_x", width: 720, active: true });
	assert.equal(count(), 12);
});
