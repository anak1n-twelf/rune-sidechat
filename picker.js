// The composer's model and effort pickers, in the app's own menus: providers open their models in a submenu, and the
// effort has a menu of its own. The plugin draws nothing here; `session.switchModel` does the switch.

const model = require("./model");

const isTable = (x) => typeof x === "object" && x !== null;

const M = {};

function capitalize(text) {
	return text === "" ? "" : text.slice(0, 1).toUpperCase() + text.slice(1);
}

// The session's model, read from its info: `model = { id, providerID, variant }`.
function currentModel(info) {
	const ref = isTable(info) && isTable(info.model) ? info.model : {};
	const providerId = typeof ref.providerID === "string" ? ref.providerID : "";
	const modelId = typeof ref.id === "string" ? ref.id : typeof ref.modelID === "string" ? ref.modelID : "";
	// The server may spell the model's default effort; here it is the empty one.
	const variant = typeof ref.variant === "string" && ref.variant !== "default" ? ref.variant : "";
	return { providerId, modelId, variant };
}

// An entry of `/api/model` lists its efforts as ids or as `{ id }`.
function variantIds(entry) {
	const list = isTable(entry.variants) ? Object.values(entry.variants) : [];
	return list
		.map((variant) => (isTable(variant) ? variant.id : variant))
		.filter((id) => typeof id === "string" && id !== "" && id !== "default");
}

/**
 * deps: { ctx, t, changed, chatFor, infoFor, request }
 * Returns { open (async), openEffort (async), variants }.
 */
function create(deps) {
	const { ctx, t, changed } = deps;
	const menu = ctx.GetService("Menu");
	const models = ctx.GetService("Models");
	const servers = ctx.GetService("Servers");
	const toast = ctx.GetService("Toast");

	const serverKey = () => servers.Current() ?? "local";
	const keyOf = (providerId, modelId) => `${providerId}:${modelId}`;

	// Each server's efforts per model, read once; a catalog change clears them.
	let variantsByServer = {};
	let reading = {};
	async function loadVariants() {
		const key = serverKey();
		if (variantsByServer[key] || reading[key]) {
			return;
		}
		const pending = reading;
		pending[key] = true;
		const [list, err] = await deps.request("GET", "/api/model");
		delete pending[key];
		// The catalog changed while this was read: a newer read owns the cache.
		if (err || pending !== reading) {
			return;
		}
		const out = {};
		for (const entry of model.items(list)) {
			if (isTable(entry) && typeof entry.id === "string" && typeof entry.providerID === "string") {
				out[keyOf(entry.providerID, entry.id)] = variantIds(entry);
			}
		}
		variantsByServer[key] = out;
		changed.Fire();
	}
	models.Changed.Connect(() => {
		variantsByServer = {};
		reading = {};
		task.spawn(loadVariants);
	});
	servers.Changed.Connect(() => {
		task.spawn(loadVariants);
	});
	task.spawn(loadVariants);

	// Safe in a render: the cache, empty until the first read lands.
	function variants(providerId, modelId) {
		return variantsByServer[serverKey()]?.[keyOf(providerId, modelId)] ?? [];
	}

	async function apply(chatId, providerId, modelId, variant) {
		const body = { id: modelId, providerID: providerId };
		if (variant !== "") {
			body.variant = variant;
		}
		const [, err] = await deps.request("POST", `/api/session/${encodeURIComponent(chatId)}/model`, { model: body });
		if (err) {
			toast.Show({ title: t("model.failed"), description: err, variant: "error" });
			return;
		}
		deps.chatFor(chatId).infoVersion += 1;
		changed.Fire();
	}

	// Picking another model starts at its default effort.
	async function open(chatId) {
		const current = currentModel(deps.infoFor(chatId)[0]);
		const providers = new Map();
		const choices = [];
		for (const entry of models.List()) {
			if (!entry.providerId || !entry.modelId) {
				continue;
			}
			let provider = providers.get(entry.providerId);
			if (!provider) {
				provider = { title: entry.providerName || entry.providerId, children: [] };
				providers.set(entry.providerId, provider);
			}
			provider.children.push({
				id: `model-${choices.length}`,
				title: entry.name || entry.modelId,
				detail: entry.free ? t("model.free") : undefined,
				checked: entry.providerId === current.providerId && entry.modelId === current.modelId,
			});
			choices.push(entry);
		}
		if (choices.length === 0) {
			toast.Info(t("model.none"));
			return;
		}
		const groups = [...providers.entries()].map(([id, provider]) => ({ id: `provider-${id}`, ...provider }));
		const picked = await menu.OpenAsync({
			anchorKey: `model:${chatId}`,
			label: t("model.title"),
			side: "top",
			items: groups.length === 1 ? groups[0].children : groups,
		});
		const match = /^model-(\d+)$/.exec(picked ?? "");
		const choice = match ? choices[Number(match[1])] : undefined;
		if (!choice || (choice.providerId === current.providerId && choice.modelId === current.modelId)) {
			return;
		}
		await apply(chatId, choice.providerId, choice.modelId, "");
	}

	async function openEffort(chatId) {
		const current = currentModel(deps.infoFor(chatId)[0]);
		const efforts = ["", ...variants(current.providerId, current.modelId)];
		if (current.modelId === "" || efforts.length === 1) {
			return;
		}
		const picked = await menu.OpenAsync({
			anchorKey: `effort:${chatId}`,
			label: t("model.effort"),
			side: "top",
			items: efforts.map((effort, index) => ({
				id: `effort-${index}`,
				title: effort === "" ? t("model.default") : capitalize(effort),
				checked: effort === current.variant,
			})),
		});
		const match = /^effort-(\d+)$/.exec(picked ?? "");
		const effort = match ? efforts[Number(match[1])] : undefined;
		if (effort === undefined || effort === current.variant) {
			return;
		}
		await apply(chatId, current.providerId, current.modelId, effort);
	}

	return { open, openEffort, variants };
}
M.create = create;

module.exports = M;
