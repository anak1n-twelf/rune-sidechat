// The dock's session list: a redraw with nothing changed reuses the memoized list, and a query or a live change rebuilds it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

let nodes = 0;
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
			if (type === "each") return (items, key, version, build) => items.map(build);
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
	const changed = signal();
	const keyp = signal();
	return {
		Text: () => text,
		SetText: (t) => {
			text = t;
			changed.Fire(t);
		},
		Changed: changed,
		KeyPressed: keyp,
		Focus() {},
	};
}

const dock = require(path.join(__dirname, "..", "dock.js"));
const sessions = [];
for (let i = 0; i < 200; i++) {
	sessions.push({ id: "s" + i, title: "Session " + i, location: { directory: "/proj/" + (i % 5) }, time: { updated: 1700000000000 + i * 1000 } });
}
let listVersion = 1;
let busy = false;
const services = {
	I18n: { T: (k, a) => k + (a ? JSON.stringify(a) : ""), Locale: () => ({ id: "en" }), RelativeTime: (n, unit) => n + " " + unit, Date: (ms) => String(ms), Changed: signal() },
	Layout: { Narrow: () => false },
	Menu: { Show() {} },
	Sessions: { Routed: () => ({ id: "s0" }), Get: (id) => (id === "s199" && busy ? { busy: true } : undefined), Changed: signal() },
	Tabs: { Open: () => false },
	Toast: { Show() {} },
	Workspace: {},
	Store: { Value: (name, def) => ({ Get: () => ({ open: true, width: 480 }), Set() {}, Changed: signal() }) },
};
const slots = [];
const ctx = {
	GetService: (n) => services[n],
	CreateEditor: editor,
	CreateSignal: signal,
	AddSlot: (d) => slots.push(d),
	Disposing: signal(),
};
const changed = signal();
dock.create({
	ctx,
	t: (k, a) => k + (a ? JSON.stringify(a) : ""),
	changed,
	chatFor: () => ({ editor: editor() }),
	infoFor: () => [undefined, "ready"],
	serverKey: () => "local",
	sessionsList: () => [sessions, "ready"],
	listVersion: () => listVersion,
	refreshList: () => {
		listVersion += 1;
	},
	draftId: () => "draft",
	render: () => null,
});
const slot = slots.find((s) => s.id === "dock");
const kept = new Map();
const view = {
	Memo: (key, version, build) => {
		const old = kept.get(key);
		if (old && old.version === version) return old.node;
		const node = build();
		kept.set(key, { version, node });
		return node;
	},
};

test("a redraw with nothing changed reuses the dock list", () => {
	nodes = 0;
	slot.render(view, { width: 1200, height: 800 });
	const first = nodes;
	assert.ok(first > 100, "the list drew rows: " + first);
	nodes = 0;
	slot.render(view, { width: 1200, height: 800 });
	assert.ok(nodes < 20, "only the header and edge are rebuilt: " + nodes);
});

test("a live change or a new list version rebuilds it", () => {
	slot.render(view, { width: 1200, height: 800 });
	busy = true;
	nodes = 0;
	slot.render(view, { width: 1200, height: 800 });
	assert.ok(nodes > 100, "busy state rebuilt the list: " + nodes);
	busy = false;
	listVersion += 1;
	nodes = 0;
	slot.render(view, { width: 1200, height: 800 });
	assert.ok(nodes > 100, "a new list version rebuilt the list: " + nodes);
});
