--!strict
-- The composer's model picker: the app's "Select model" dialog as far as a plugin can draw it. A search row over
-- the catalog, providers as sections, 32 pt rows with the check before the name, and the model's efforts in a
-- flyout beside its row. The host keeps its own dialog and hover intent to itself; this follows their layout,
-- grouping and keyboard rules instead.

local ui = require("@opencode/ui")
local model = require("./model")

local DIALOG = "model"
-- The efforts' flyout, opened beside a model row or the composer's effort trigger.
local EFFORT = "effort"

-- The app's model dialog (`crates/opencode-ui/src/popover/mod.rs` LIST, `select-dialog.css`): 6 pt inset, 32 pt
-- rows 2 apart with 6 pt corners, 8 in before the check slot and 3 after, a group's title 20 tall 16 below what
-- is above it, and a 28 pt search row with its glass in a 24 pt slot.
local LIST_INSET = 6
local ROW_H = 32
local ROW_GAP = 2
local ROW_RADIUS = 6
local PAD_L = 8
local PAD_R = 3
local GAP = 6
local HEADER_H = 20
local HEADER_TOP = 16
local SEARCH_H = 28

-- The flyout (`pickers/flyout.rs`): 160 wide, menu rows 28 tall inside its 2 pt inset, its stats 11 on 16.
local FLYOUT_W = 160
local FLYOUT_ROW_H = 28
local FLYOUT_PAD_L = 12
local FLYOUT_PAD_R = 6

export type Deps = {
	ctx: WindowContext,
	t: (key: string, args: { [string]: any }?) -> string,
	changed: ScriptSignal<>,
	chatFor: (id: string) -> any,
	infoFor: (id: string) -> (any, ResourceStatus),
}

export type Picker = {
	open: (chatId: string) -> (),
	-- The session model's efforts, for the composer's effort trigger: empty when it has none.
	variants: (providerId: string, modelId: string) -> { string },
	-- Opens the current model's flyout beside the composer's effort trigger.
	openEffort: (chatId: string) -> (),
	mount: () -> Contribution,
}

type Row = {
	key: string,
	providerId: string,
	providerName: string,
	modelId: string,
	name: string,
	free: boolean,
	contextLimit: number?,
	variants: { string },
}

type Group = {
	id: string,
	name: string,
	items: { Row },
}

type State = {
	chatId: string?,
	pending: string?,
	-- The row under the pointer: its effort and chevron show, as the app shows them on the lit row.
	lit: string?,
	applying: boolean,
}

-- Shared styles, frozen so the host decodes them once.
local NAME = table.freeze({
	size = 13,
	lineHeight = 16,
	color = "text-base" :: Color,
	noWrap = true,
	truncate = true,
	grow = 1,
	shrink = true,
	minW = 0,
})
local EFFECT = table.freeze({
	size = 13,
	lineHeight = 16,
	color = "text-muted" :: Color,
	noWrap = true,
	truncate = true,
	shrink = true,
	minW = 0,
	maxW = 120,
})
local HEADER = table.freeze({
	size = 12,
	lineHeight = 18,
	color = "text-faint" :: Color,
	noWrap = true,
	truncate = true,
	pb = 2,
})
local EMPTY = table.freeze({ size = 13, lineHeight = 16, color = "text-muted" :: Color })
local BADGE = table.freeze({
	h = 16,
	px = 4,
	radius = 2,
	center = true,
	fill = "surface-2" :: Color,
	border = "border-base" :: Color,
	borderWidth = 0.5,
})
local BADGE_TEXT = table.freeze({
	size = 11,
	lineHeight = 11,
	weight = "medium" :: FontWeight,
	tracking = 0.05,
	color = "text-muted" :: Color,
	noWrap = true,
})
local CHECK = table.freeze({ w = 16, h = 16, shrink = true, center = true })
local CHECK_ICON = table.freeze({ size = 16, color = "icon-base" :: Color })
local ROW = table.freeze({
	w = "full" :: UiSize,
	h = ROW_H,
	pl = PAD_L,
	pr = PAD_R,
	gap = GAP,
	radius = ROW_RADIUS,
	align = "center" :: UiAlign,
	hover = "surface-hover" :: Color,
	focusable = true,
})
local SEARCH_GLASS = table.freeze({ w = 24, h = "full" :: UiSize, pl = 8, center = true, shrink = true })
local DETAILS = table.freeze({
	size = 11,
	lineHeight = 16,
	color = "text-muted" :: Color,
	wrap = true,
})

local M = {}

-- "high" reads "High", as the app capitalizes an effort.
local function capitalize(text: string): string
	if text == "" then
		return ""
	end
	return text:sub(1, 1):upper() .. text:sub(2)
end

-- A token count in the catalog's compact notation: 200K, 1M.
local function compact(n: number): string
	local value = math.floor(n)
	for _, unit in { { 1e12, "T" }, { 1e9, "B" }, { 1e6, "M" }, { 1e3, "K" } } do
		if value >= unit[1] then
			return tostring(math.floor(value / unit[1])) .. unit[2]
		end
	end
	return tostring(value)
end

function M.create(deps: Deps): Picker
	local t = deps.t
	local changed = deps.changed
	local ctx = deps.ctx
	local dialog = ctx:GetService("Dialog")
	local popover = ctx:GetService("Popover")
	local models = ctx:GetService("Models")
	local server = ctx:GetService("Server")
	local servers = ctx:GetService("Servers")
	local toast = ctx:GetService("Toast")

	local state: State = {
		chatId = nil,
		pending = nil,
		lit = nil,
		applying = false,
	}
	local search = ctx:CreateEditor("")

	-- The session's model and effort, read from its info: `model = { id, providerID, variant }`.
	local function currentModel(info: any): (string, string)
		if type(info) ~= "table" or type(info.model) ~= "table" then
			return "", ""
		end
		local ref = info.model
		local provider = if type(ref.providerID) == "string" then ref.providerID else ""
		local id = if type(ref.id) == "string" then ref.id
			elseif type(ref.modelID) == "string" then ref.modelID
			else ""
		if id == "" then
			return "", ""
		end
		local variant = if type(ref.variant) == "string" then ref.variant else ""
		-- The server may spell the model's default effort; the picker's row for it is the empty one.
		if variant == "default" then
			variant = ""
		end
		return provider .. ":" .. id, variant
	end

	-- The server's `/api/model`: the catalog Models:List describes, with each model's effort ids.
	local function readVariants(): ({ [string]: { string } }?, boolean)
		local response = server:RequestAsync("GET", "/api/model")
		if not response.ok or type(response.json) ~= "table" then
			return nil, false
		end
		local out: { [string]: { string } } = {}
		for _, entry in model.items(response.json) do
			if type(entry) == "table" and type(entry.id) == "string" and type(entry.providerID) == "string" then
				local variants = {}
				if type(entry.variants) == "table" then
					for _, variant in entry.variants do
						local id = if type(variant) == "string" then variant
							elseif type(variant) == "table" and type(variant.id) == "string" then variant.id
							else nil
						-- `default` is the row this picker draws for no effort; a model need not list it twice.
						if id and id ~= "" and id ~= "default" then
							table.insert(variants, id)
						end
					end
				end
				out[entry.providerID .. ":" .. entry.id] = variants
			end
		end
		return out, true
	end

	-- Each server's catalog is read once; a catalog change clears every cache.
	local variantsByServer: { [string]: { [string]: { string } } } = {}
	models.Changed:Connect(function()
		variantsByServer = {}
	end)
	-- Reads the catalog once per server. Yields: only handlers and tasks call it, never a render.
	local function variantsFor(): { [string]: { string } }
		local key = servers:Current() or "local"
		local cached = variantsByServer[key]
		if cached then
			return cached
		end
		local read, ok = readVariants()
		if ok and read then
			variantsByServer[key] = read
			return read
		end
		return {}
	end
	-- What a render may read: the cache, empty until the first read lands.
	local function cachedVariants(): { [string]: { string } }
		return variantsByServer[servers:Current() or "local"] or {}
	end
	task.spawn(function()
		for _ = 1, 5 do
			if variantsByServer[servers:Current() or "local"] then
				break
			end
			variantsFor()
			task.wait(2)
		end
	end)

	-- The catalog as rows, in the order the app lists it so provider sections keep that order.
	local function allRows(): { Row }
		local variants = cachedVariants()
		local out = {}
		for _, entry in models:List() do
			local providerId = if type(entry.providerId) == "string" then entry.providerId else ""
			local modelId = if type(entry.modelId) == "string" then entry.modelId else ""
			if providerId ~= "" and modelId ~= "" then
				local key = providerId .. ":" .. modelId
				local name = if type(entry.name) == "string" and entry.name ~= "" then entry.name else modelId
				local providerName = if type(entry.providerName) == "string" and entry.providerName ~= ""
					then entry.providerName
					else providerId
				local info = models:Get(providerId, modelId)
				table.insert(out, {
					key = key,
					providerId = providerId,
					providerName = providerName,
					modelId = modelId,
					name = name,
					free = entry.free == true,
					contextLimit = if type(info.contextLimit) == "number" then info.contextLimit else nil,
					variants = variants[key] or {},
				})
			end
		end
		return out
	end

	local function matches(row: Row, needle: string): boolean
		if needle == "" then
			return true
		end
		return string.find(string.lower(row.name), needle, 1, true) ~= nil
			or string.find(string.lower(row.providerName), needle, 1, true) ~= nil
			or string.find(string.lower(row.providerId), needle, 1, true) ~= nil
			or string.find(string.lower(row.modelId), needle, 1, true) ~= nil
	end

	-- Providers as sections, in the catalog's order, as the app's dialog groups them.
	local function sections(rows: { Row }, needle: string): { Group }
		local order: { Group } = {}
		local byId: { [string]: Group } = {}
		for _, row in rows do
			if matches(row, needle) then
				local group = byId[row.providerId]
				if not group then
					group = { id = row.providerId, name = row.providerName, items = {} }
					byId[row.providerId] = group
					table.insert(order, group)
				end
				table.insert(group.items, row)
			end
		end
		return order
	end

	local function effortLabel(variant: string): string
		if variant == "" or variant == "default" then
			return t("model.default")
		end
		return capitalize(variant)
	end

	local function dismiss()
		state.chatId = nil
		state.pending = nil
		state.lit = nil
		state.applying = false
		if search:Text() ~= "" then
			search:SetText("")
		end
	end

	local function closeFlyout()
		popover:Close()
	end

	-- `session.switchModel`: `{ model: { id, providerID, variant? } }`, no variant for the model's default.
	local function apply(chatId: string, row: Row, variant: string)
		if state.applying then
			return
		end
		state.applying = true
		changed:Fire()
		local body: { [string]: any } = { id = row.modelId, providerID = row.providerId }
		if variant ~= "" then
			body.variant = variant
		end
		local response = server:RequestAsync("POST", "/api/session/" .. server:EncodeUri(chatId) .. "/model", { model = body })
		state.applying = false
		if not response.ok then
			local reason = response.error
			if not reason or reason == "" then
				reason = tostring(response.status) .. " " .. string.sub(response.text or "", 1, 200)
			end
			toast:Show({ title = t("model.failed"), description = reason, variant = "error" })
			changed:Fire()
			return
		end
		deps.chatFor(chatId).infoVersion += 1
		changed:Fire()
		closeFlyout()
		dialog:Close()
		dismiss()
	end

	-- The efforts' flyout beside `anchorKey`: Default and each effort, the one the session runs with checked,
	-- then what the model is, as the app's flyout does.
	local function openEffort(chatId: string, row: Row, anchorKey: string)
		state.chatId = chatId
		state.pending = row.key
		popover:Open({
			id = EFFORT,
			anchorKey = anchorKey,
			triggerKey = anchorKey,
			side = "right" :: Side,
			align = "start" :: Align,
			gap = 6,
			data = { chatId = chatId, key = row.key },
		})
	end

	-- A press on a model with efforts opens them beside its row; one without picks it at its default.
	local function pick(chatId: string, row: Row)
		if state.applying then
			return
		end
		if #row.variants > 0 then
			openEffort(chatId, row, "model:" .. row.key)
		else
			apply(chatId, row, "")
		end
	end

	local function checkSlot(selected: boolean): UiNode
		local children: { UiNode } = {}
		if selected then
			table.insert(children, ui.icon("check", CHECK_ICON))
		end
		return ui.box(CHECK, children)
	end

	local function freeBadge(): UiNode
		return ui.row(BADGE, { ui.text(t("model.free"), BADGE_TEXT) })
	end

	local function modelRow(view: View, chatId: string, row: Row, currentKey: string, currentVariant: string): UiNode
		local selected = row.key == currentKey
		local lit = state.lit == row.key or state.pending == row.key
		local children: { UiNode } = { checkSlot(selected), ui.text(row.name, NAME) }
		if row.free then
			table.insert(children, freeBadge())
		end
		-- The effort it would run with and a chevron, on the row under the pointer, as the app's lit row has.
		if lit then
			table.insert(children, ui.row({ shrink = true, minW = 0, gap = 4, align = "center" :: UiAlign }, {
				ui.text(effortLabel(currentVariant), EFFECT),
				ui.icon("chevron-right", { size = 16, color = "icon-weak" :: Color }),
			}))
		end
		return ui.option({
			key = "model:" .. row.key,
			w = ROW.w,
			h = ROW.h,
			direction = "row",
			pl = ROW.pl,
			pr = ROW.pr,
			gap = ROW.gap,
			radius = ROW.radius,
			align = ROW.align,
			hover = ROW.hover,
			focusable = ROW.focusable,
			selected = selected,
			label = if selected then row.name .. ", " .. t("model.selected") else row.name,
			disabled = state.applying,
			onHover = view:Handler(function(ev: UiEvent)
				local entered = ev.entered == true
				if entered and state.lit ~= row.key then
					state.lit = row.key
					changed:Fire()
				elseif not entered and state.lit == row.key then
					state.lit = nil
					changed:Fire()
				end
			end),
			onPress = view:Handler(function()
				pick(chatId, row)
			end),
		}, children)
	end

	-- Enter in the search field picks the first visible row; each render points this at that row.
	local searchSubmitted: (() -> ())? = nil

	local function modelsStep(view: View, chatId: string, rows: { Row }, currentKey: string, currentVariant: string): UiNode
		local needle = string.lower(model.trim(search:Text()))
		local groups = sections(rows, needle)
		local children: { UiNode } = {}
		for _, group in groups do
			local top = if #children == 0 then HEADER_TOP - LIST_INSET else HEADER_TOP
			table.insert(
				children,
				ui.row({
					key = "group:" .. group.id,
					w = "full" :: UiSize,
					h = top + HEADER_H,
					pl = PAD_L,
					pr = PAD_R,
					pt = top,
					pb = 2,
					align = "center" :: UiAlign,
				}, {
					ui.text(group.name, HEADER),
				})
			)
			for _, row in group.items do
				table.insert(children, modelRow(view, chatId, row, currentKey, currentVariant))
			end
		end
		if #children == 0 then
			table.insert(children, ui.row({ key = "model-empty", w = "full" :: UiSize, h = 120, center = true }, {
				ui.text(t("model.none"), EMPTY),
			}))
		end
		local first = if #groups > 0 and #groups[1].items > 0 then groups[1].items[1] else nil
		if first then
			local choice = first
			searchSubmitted = function()
				pick(chatId, choice)
			end
		else
			searchSubmitted = nil
		end
		return ui.col({ key = "models-step", w = "full" :: UiSize, h = "full" :: UiSize, gap = 0 }, {
			-- The search row (`search_row` in the app): 6 in, a 28 pt field whose glass sits 8 into a 24 pt slot,
			-- then a hairline across the surface.
			ui.col({ w = "full" :: UiSize, pt = LIST_INSET, gap = LIST_INSET }, {
				ui.row({ w = "full" :: UiSize, px = LIST_INSET }, {
					ui.row({ key = "model-search", h = SEARCH_H, w = "full" :: UiSize, pr = 2, gap = 8, align = "center" :: UiAlign }, {
						ui.row(SEARCH_GLASS, {
							ui.icon("magnifying-glass", { size = 16, color = "icon-weak" :: Color }),
						}),
						ui.field({
							key = "model-search-field",
							editor = search,
							placeholder = t("model.search"),
							label = t("model.search"),
							variant = "bare",
							w = "full" :: UiSize,
							grow = 1,
							shrink = true,
							minW = 0,
							focusDown = "model-list",
						}),
					}),
				}),
				ui.divider({ w = "full" :: UiSize }),
			}),
			ui.listbox({
				key = "model-list",
				w = "full" :: UiSize,
				grow = 1,
				minH = 0,
				scrollY = true,
				focusGroup = true,
				gap = ROW_GAP,
				px = LIST_INSET,
				pb = LIST_INSET,
			}, children),
		})
	end

	-- The flyout's stats under its efforts: the provider and the model's context window.
	local function details(row: Row): UiNode?
		if not row.contextLimit then
			return nil
		end
		return ui.col({ key = "effort-details", w = "full" :: UiSize, px = FLYOUT_PAD_L + 2, py = 8 }, {
			ui.text(t("model.context", { provider = row.providerName, context = compact(row.contextLimit) }), DETAILS),
		})
	end

	local function effortRow(
		view: View,
		chatId: string,
		row: Row,
		variant: string,
		currentKey: string,
		currentVariant: string
	): UiNode
		local selected = row.key == currentKey and currentVariant == variant
		local label = effortLabel(variant)
		return ui.option({
			key = "effort:" .. (if variant == "" then "default" else variant),
			w = "full" :: UiSize,
			h = FLYOUT_ROW_H,
			direction = "row",
			pl = FLYOUT_PAD_L,
			pr = FLYOUT_PAD_R,
			gap = 8,
			radius = 4,
			align = "center" :: UiAlign,
			hover = "surface-hover" :: Color,
			focusable = true,
			selected = selected,
			label = if selected then label .. ", " .. t("model.selected") else label,
			disabled = state.applying,
			onPress = view:Handler(function()
				apply(chatId, row, variant)
			end),
		}, {
			ui.row({ grow = 1, shrink = true, minW = 0 }, { ui.text(label, NAME) }),
			checkSlot(selected),
		})
	end

	local function renderEffort(view: View, props: PopoverProps): UiNode?
		local data = props.data
		if type(data) ~= "table" or type(data.chatId) ~= "string" or type(data.key) ~= "string" then
			return nil
		end
		local chatId: string = data.chatId
		local info = select(1, deps.infoFor(chatId))
		local currentKey, currentVariant = currentModel(info)
		local found: Row? = nil
		for _, candidate in allRows() do
			if candidate.key == data.key then
				found = candidate
				break
			end
		end
		if not found then
			return nil
		end
		local row: Row = found
		local options: { string } = { "" }
		for _, variant in row.variants do
			table.insert(options, variant)
		end
		local rows: { UiNode } = {}
		for _, variant in options do
			table.insert(rows, effortRow(view, chatId, row, variant, currentKey, currentVariant))
		end
		local children: { UiNode } = { ui.col({ w = "full" :: UiSize, py = 2, gap = 0 }, rows) }
		local stats = details(row)
		if stats then
			table.insert(children, ui.divider({ key = "effort-rule", w = "full" :: UiSize }))
			table.insert(children, stats)
		end
		-- The app's popover card: the host's `surface` flag is newer than this build, so the frame is ours.
		return ui.frame({
			key = "effort-flyout",
			w = "full" :: UiSize,
			fill = "bg-base" :: Color,
			border = "border-weak" :: Color,
			borderWidth = 0.5,
			radius = 10,
			shadow = "floating" :: Elevation,
			clip = true,
		}, children)
	end

	local function render(view: View, props: DialogProps): UiNode?
		local chatId = state.chatId
		if not chatId then
			local data = props.data
			if type(data) == "table" and type(data.chatId) == "string" then
				chatId = data.chatId
			end
		end
		if not chatId then
			return nil
		end
		local info = select(1, deps.infoFor(chatId))
		local currentKey, currentVariant = currentModel(info)
		return modelsStep(view, chatId, allRows(), currentKey, currentVariant)
	end

	-- Enter in the search field: the host fires the editor's `Submitted` for every field, not a field's `onSubmit`
	-- (that one is only routed in auxiliary windows). The render keeps it pointed at the first visible row.
	search.Submitted:Connect(function()
		if state.chatId and searchSubmitted then
			searchSubmitted()
		end
	end)
	-- Redraw the dialog's list as its text changes. The editor's version also moves on selection and focus, which
	-- need no redraw (and would rebuild the list under the reader's keys).
	local query = ""
	search.Changed:Connect(function()
		local text = search:Text()
		if text ~= query then
			query = text
			if state.chatId then
				changed:Fire()
			end
		end
	end)

	local function open(chatId: string)
		variantsFor()
		search:SetText("")
		state.chatId = chatId
		state.pending = nil
		state.lit = nil
		state.applying = false
		changed:Fire()
		dialog:Open(DIALOG, { chatId = chatId })
	end

	-- The composer's effort trigger: the current model's flyout beside it.
	local function openEffortFor(chatId: string)
		variantsFor()
		local info = select(1, deps.infoFor(chatId))
		local key = currentModel(info)
		if key == "" then
			return
		end
		for _, row in allRows() do
			if row.key == key then
				openEffort(chatId, row, "effort:" .. chatId)
				return
			end
		end
	end

	local function variants(providerId: string, modelId: string): { string }
		return cachedVariants()[providerId .. ":" .. modelId] or {}
	end

	local function mount(): Contribution
		ctx:AddPopover({
			id = EFFORT,
			title = t("model.effort"),
			width = FLYOUT_W,
			render = renderEffort,
		})
		return ctx:AddDialog({
			id = DIALOG,
			title = t("model.pick"),
			size = "large",
			render = render,
			onDismiss = dismiss,
		})
	end

	return {
		open = open,
		variants = variants,
		openEffort = openEffortFor,
		mount = mount,
	}
end

return M
