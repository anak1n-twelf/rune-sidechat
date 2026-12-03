--!strict
-- The side chat tab draws the fork's conversation the way a session's own page draws one: the prompt as a bubble
-- at the end, the reply as Markdown, activity as 28 pt rows, and under the words a footer that appears under the
-- pointer with Copy, the agent, the model and how long the turn took. The composer below is the session composer's
-- shape: the card, the prompt, then Add, the agent and model pickers and Send. Renders read cached server
-- resources only and never yield; actions run in handlers.

local ui = require("@opencode/ui")
local model = require("./model")

-- Files attached to the next prompt, sent by their path on the server.
export type PathAttachment = { name: string, mime: string, path: string }

-- What each Copy button in a tab copied, so a changed text clears the mark.
export type Copied = { question: string?, answer: string? }

-- Window-local state per side chat, by fork session id. Owned by init.luau.
export type Chat = {
	id: string,
	-- Bumped on every server event about the fork: the version of its message and permission reads.
	version: number,
	-- Bumped when its metadata or title changes: the version of its info read.
	infoVersion: number,
	-- From execution events: true while a turn runs, false once it ended, nil before any event.
	busy: boolean?,
	sending: boolean,
	-- os.clock() until which a reply is due: keeps polling while the event stream is silent.
	due: number,
	completed: number,
	archiveScheduled: boolean?,
	-- A read is already scheduled for a burst of events.
	scheduled: boolean,
	-- The last answers that decoded, so a re-read in flight does not blank the timeline.
	info: any,
	messages: { any }?,
	-- Metadata known before the server echoes it back (right after the fork).
	meta: model.Meta?,
	-- The composer's host-owned field, made on the tab's first render.
	editor: Editor?,
	-- Rows the reader expanded, by row key.
	expanded: { [string]: boolean },
	-- Files waiting for the next prompt.
	paths: { PathAttachment },
	copied: Copied,
}

export type Api = {
	ctx: WindowContext,
	t: (key: string, args: { [string]: any }?) -> string,
	changed: ScriptSignal<>,
	chatFor: (id: string) -> Chat,
	infoFor: (id: string) -> (any, ResourceStatus),
	metaFor: (id: string) -> model.Meta?,
	messagesFor: (id: string) -> ({ any }, ResourceStatus),
	permissionsFor: (id: string) -> { any },
	send: (id: string, text: string?) -> (),
	stop: (id: string) -> (),
	reply: (id: string, requestId: string, decision: string) -> (),
	start: (question: string?) -> (),
	attach: (id: string) -> (),
	detach: (id: string, index: number) -> (),
	pickAgent: (id: string) -> (),
	pickModel: (id: string) -> (),
	pickEffort: (id: string) -> (),
	variantsFor: (providerId: string, modelId: string) -> { string },
}

-- The session page's measure: 744 with its 24 pt sides (696 of text), and the composer's, 12 pt wider on
-- each side (opencode-ui style.rs CONTENT_W and DOCK_W).
local SESSION_W = 744
local DOCK_W = 720
local DOCK_SIDE = 12
-- The timeline's rhythm (rhythm.rs): around what the user did, between the agent's words and its
-- activity, and between two rows of one kind.
local GAP_L = 32
local GAP_M = 20
local GAP_S = 16
-- min(82%, 64ch) at 14 pt (style.rs BUBBLE_MAX).
local BUBBLE_MAX = 570.5
local COPIED_SECONDS = 2

-- Shared styles, frozen so the host decodes them once.
local ROOT = table.freeze({ w = "full" :: UiSize, h = "full" :: UiSize, grow = 1, fill = "bg-base" :: Color })
local SCROLL = table.freeze({
	w = "full" :: UiSize,
	grow = 1,
	minH = 0,
	scrollY = true,
	stickBottom = true,
	align = "center" :: UiAlign,
})
local CONTENT = table.freeze({ w = "full" :: UiSize, maxW = SESSION_W, px = 24, pt = 16, pb = 32 })
local DOCK = table.freeze({ w = "full" :: UiSize, align = "center" :: UiAlign, px = DOCK_SIDE, pb = DOCK_SIDE, gap = 8 })
-- The session composer's card (`composer.rs`): 88 tall at rest, 10 pt corners, the raised elevation.
local CARD = table.freeze({
	w = "full" :: UiSize,
	maxW = DOCK_W,
	minH = 88,
	fill = "surface-1" :: Color,
	radius = 10,
	shadow = "raised" :: Elevation,
	-- The effort's "Default" shows only under the pointer, as the session composer's does.
	hoverGroup = true,
})

local PROMPT = table.freeze({ w = "full" :: UiSize, align = "end" :: UiAlign, hoverGroup = true })
local BUBBLE = table.freeze({
	maxW = BUBBLE_MAX,
	shrink = true,
	px = 12,
	py = 8,
	radius = 10,
	fill = "surface-2" :: Color,
})
local BUBBLE_TEXT = table.freeze({
	size = 14,
	lineHeight = 21,
	color = "text-base" :: Color,
	wrap = true,
	selectable = true,
	dir = "auto",
})
local PROMPT_FOOTER = table.freeze({
	w = "full" :: UiSize,
	h = 20,
	mt = 8,
	gap = 8,
	align = "center" :: UiAlign,
	revealOnHover = true,
})
local ANSWER = table.freeze({ w = "full" :: UiSize, hoverGroup = true })
local ANSWER_FOOTER = table.freeze({
	h = 20,
	mt = 8,
	gap = 4,
	align = "center" :: UiAlign,
	revealOnHover = true,
})
local TRIGGER = table.freeze({
	w = "full" :: UiSize,
	h = 28,
	gap = 6,
	align = "center" :: UiAlign,
	radius = 4,
	cursor = "pointer",
	hoverGroup = true,
})
local ROW_LABEL = table.freeze({ size = 13, lineHeight = 16, color = "text-muted" :: Color, shrink = true, minW = 0, truncate = true })
local ROW_HINT = table.freeze({ size = 12, lineHeight = 16, color = "text-faint" :: Color, shrink = true, minW = 0, truncate = true })
local ROW_ICON = table.freeze({ size = 16, color = "icon-weak" :: Color })
local DETAIL = table.freeze({ w = "full" :: UiSize, pl = 12, pt = 4, gap = 6 })
local DETAIL_ROW = table.freeze({ w = "full" :: UiSize, h = 20, gap = 6, align = "center" :: UiAlign })
local DETAIL_NAME = table.freeze({ size = 13, lineHeight = 20, mono = true, color = "text-base" :: Color, noWrap = true })
local THOUGHT = table.freeze({ size = 13, lineHeight = 20, color = "text-muted" :: Color, w = "full" :: UiSize })
local META_CUT = table.freeze({
	size = 12,
	lineHeight = 18,
	tracking = 0.05,
	color = "text-faint" :: Color,
	noWrap = true,
	truncate = true,
	shrink = true,
	minW = 0,
})
local COPY = table.freeze({
	role = "button" :: Role,
	helpSide = "top" :: Side,
	w = 24,
	h = 24,
	center = true,
	radius = 6,
	hover = "surface-hover" :: Color,
	press = "surface-press" :: Color,
})
local COPY_ICON = table.freeze({ size = 14, color = "icon-weak" :: Color })
local TOOLBAR = table.freeze({ w = "full" :: UiSize, h = 44, px = 8, gap = 2, align = "center" :: UiAlign })
local GHOST = table.freeze({
	role = "button" :: Role,
	h = 28,
	pl = 11,
	pr = 7,
	gap = 4,
	radius = 6,
	align = "center" :: UiAlign,
	hover = "surface-hover" :: Color,
	press = "surface-press" :: Color,
})
-- The toolbar's words (`button-v2`, `style.rs` UI): 13/440, 16 tall, -0.04 tracking, tabular figures.
local GHOST_TEXT = table.freeze({
	size = 13,
	lineHeight = 16,
	tracking = -0.04,
	tabular = true,
	color = "text-muted" :: Color,
	noWrap = true,
	fadeOut = true,
	shrink = true,
	minW = 0,
})
-- The model's provider, quieter than the name (`pickers/view.rs` model_trigger, `text-faint`).
local PROVIDER_TEXT = table.freeze({
	size = 13,
	lineHeight = 16,
	tracking = -0.04,
	tabular = true,
	color = "text-faint" :: Color,
	noWrap = true,
	fadeOut = true,
	shrink = true,
	minW = 0,
})
-- The `/` between provider and model (`composer.rs` slash): 6 pt of room to its ink on each side.
local SLASH_TEXT = table.freeze({
	size = 13,
	lineHeight = 16,
	tracking = -0.04,
	color = "icon-weaker" :: Color,
	noWrap = true,
	ml = 5,
	mr = 5,
})
local ADD = table.freeze({
	role = "button" :: Role,
	w = 28,
	h = 28,
	mr = 2,
	radius = 6,
	center = true,
	hover = "surface-hover" :: Color,
	press = "surface-press" :: Color,
})
-- An attachment's card (`attachment-card.css`): 160 wide, 8 in, its name over its type 6 apart, on the hover
-- overlay behind a 0.5 hairline (`composer/attachments.rs` `card`).
local CHIP = table.freeze({
	w = 160,
	p = 8,
	gap = 6,
	radius = 6,
	fill = "surface-hover" :: Color,
	border = "border-weak" :: Color,
	borderWidth = 0.5,
	hoverGroup = true,
})
local CHIP_TITLE = table.freeze({
	size = 11,
	lineHeight = 14,
	weight = "medium" :: FontWeight,
	tracking = 0.05,
	color = "text-base" :: Color,
	truncate = true,
	w = "full" :: UiSize,
})
local CHIP_TYPE = table.freeze({ size = 11, lineHeight = 14, tracking = 0.05, color = "text-muted" :: Color, truncate = true })
local CHIP_TYPE_ROW = table.freeze({ w = "full" :: UiSize, minH = 16, align = "center" :: UiAlign })
-- Its remove (`attachments.rs` `remove_button`): a 16 pt circle over the card's top-right corner, under the pointer.
local CHIP_REMOVE = table.freeze({
	role = "button" :: Role,
	pin = { left = 148, top = -4 },
	w = 16,
	h = 16,
	radius = 8,
	center = true,
	fill = "icon-weak" :: Color,
	border = "surface-1" :: Color,
	revealOnHover = true,
})
-- One row that scrolls sideways instead of wrapping (`attachments.rs` `attachments-strip`).
local CHIPS = table.freeze({ w = "full" :: UiSize, px = 8, pt = 8, pb = 4, gap = 8, scrollX = true, align = "center" :: UiAlign })

local M = {}

-- The newest reply is still streaming: an assistant message after the last question, not completed yet.
local function lastAssistantOpen(all: { any }): boolean
	for index = #all, 1, -1 do
		local message = all[index]
		if message.type == "assistant" then
			return type(message.time) ~= "table" or message.time.completed == nil
		elseif message.type == "user" then
			return false
		end
	end
	return false
end

local function joinNonEmpty(parts: { string? }, separator: string): string
	local out = {}
	for _, part in parts do
		if part and part ~= "" then
			table.insert(out, part)
		end
	end
	return table.concat(out, separator)
end

function M.create(api: Api): (view: View, props: PanelProps) -> UiNode?
	local t = api.t
	local i18n = api.ctx:GetService("I18n")
	local models = api.ctx:GetService("Models")
	local system = api.ctx:GetService("System")

	-- Each mark's press, so a press again restarts its time.
	local presses: { [string]: number } = {}

	local function markCopied(state: Chat, field: "question" | "answer", text: string)
		if field == "question" then
			state.copied.question = text
			state.copied.answer = nil
		else
			state.copied.answer = text
			state.copied.question = nil
		end
		local slot = `{state.id}/{field}`
		local press = (presses[slot] or 0) + 1
		presses[slot] = press
		api.changed:Fire()
		task.delay(COPIED_SECONDS, function()
			if presses[slot] ~= press then
				return
			end
			if field == "question" then
				state.copied.question = nil
			else
				state.copied.answer = nil
			end
			api.changed:Fire()
		end)
	end

	local function copyButton(view: View, state: Chat, field: "question" | "answer", text: string, key: string): UiNode
		local copied = if field == "question" then state.copied.question == text else state.copied.answer == text
		local label = t(if copied then "copy.copied" else "copy.message")
		return ui.row(COPY, {
			key = key,
			label = label,
			help = label,
			helpOpen = copied,
			onPress = view:Handler(function()
				system:CopyText(text)
				markCopied(state, field, text)
			end),
		}, {
			ui.icon(if copied then "check" else "outline-copy", COPY_ICON),
		})
	end

	-- model::capitalize: "build" reads "Build".
	local function capitalize(text: string?): string
		if text == nil or text == "" then
			return ""
		end
		return text:sub(1, 1):upper() .. text:sub(2)
	end

	local function modelName(ref: any): string
		if type(ref) ~= "table" then
			return ""
		end
		local provider = if type(ref.providerID) == "string" then ref.providerID else ""
		local id = if type(ref.id) == "string" and ref.id ~= "" then ref.id
			elseif type(ref.modelID) == "string" then ref.modelID
			else ""
		if id == "" then
			return ""
		end
		return models:Get(provider, id).modelName or id
	end

	-- The model's button, as the session composer's (`pickers/view.rs` model_trigger): the provider
	-- in text-faint, a slash, then the name. One string would paint the slash the same as the name.
	local function modelLabel(ref: any): UiNode
		if type(ref) ~= "table" or type(ref.id) ~= "string" or ref.id == "" then
			return ui.text(t("model.unknown"), GHOST_TEXT)
		end
		local providerId = if type(ref.providerID) == "string" then ref.providerID else ""
		local info = models:Get(providerId, ref.id)
		local name = info.modelName or ref.id
		local provider = if type(info.providerName) == "string" and info.providerName ~= "" then info.providerName else nil
		if not provider then
			return ui.text(name, GHOST_TEXT)
		end
		return ui.row({ key = "model-label", gap = 0, shrink = true, minW = 0, align = "center" :: UiAlign }, {
			ui.text(provider, PROVIDER_TEXT),
			ui.text("/", SLASH_TEXT),
			ui.text(name, GHOST_TEXT),
		})
	end

	-- The card's subtitle (`attachments.rs` `type_label`): PDF for a PDF, the extension otherwise, File for none.
	local function typeLabel(name: string): string
		local base = string.match(name, "[^/\\]+$") or name
		local ext = string.match(base, "%.([%w]+)$")
		if ext == nil then
			return t("composer.fileType")
		end
		ext = string.lower(ext)
		return if ext == "pdf" then "PDF" else string.upper(ext)
	end

	local function agentName(info: any): string
		if type(info) == "table" and type(info.agent) == "string" and info.agent ~= "" then
			return capitalize(info.agent)
		end
		return capitalize("build")
	end

	local function effortName(info: any): string
		local variant = if type(info) == "table" and type(info.model) == "table" and type(info.model.variant) == "string"
			then info.model.variant
			else ""
		if variant == "" or variant == "default" then
			return t("model.default")
		end
		return capitalize(variant)
	end

	-- The efforts the session's model offers (/api/model), read once per catalog by the picker.
	local function effortsOf(info: any): { string }
		if type(info) ~= "table" or type(info.model) ~= "table" then
			return {}
		end
		local ref = info.model
		local provider = if type(ref.providerID) == "string" then ref.providerID else ""
		local id = if type(ref.id) == "string" then ref.id
			elseif type(ref.modelID) == "string" then ref.modelID
			else ""
		if provider == "" or id == "" then
			return {}
		end
		return api.variantsFor(provider, id)
	end

	local function metaLine(meta: any): string
		if not meta then
			return ""
		end
		return joinNonEmpty({
			capitalize(meta.agent),
			modelName(meta.model),
			if meta.seconds then t("meta.seconds", { seconds = meta.seconds }) else nil,
			if meta.speed then t("meta.speed", { speed = meta.speed }) else nil,
		}, " \u{b7} ")
	end

	-- The composer's field. Editors are host-owned; make one per side chat the first time its tab draws.
	local function editorFor(state: Chat): Editor
		local existing = state.editor
		if existing then
			return existing
		end
		local editor = api.ctx:CreateEditor("")
		state.editor = editor
		local empty = true
		-- Redraw only when the field turns empty or not: the send button's state follows it.
		editor.Changed:Connect(function(text: string)
			local now = model.trim(text) == ""
			if now ~= empty then
				empty = now
				api.changed:Fire()
			end
		end)
		-- Enter writes a line and Mod+Enter sends, as the session composer's field does (`multiline`): the
		-- field's `onSubmit` is the composer's `submit_or_stop`.
		return editor
	end

	local function toggle(view: View, state: Chat, key: string): UiHandler
		return view:Handler(function()
			state.expanded[key] = not state.expanded[key]
			api.changed:Fire()
		end)
	end

	local function toolSummary(row: any): string
		if row.tool == "explore" then
			local parts = {}
			for _, entry in model.exploreCounts(row.parts) do
				table.insert(parts, t(`unit.{entry[1]}`, { count = entry[2] }))
			end
			return table.concat(parts, ", ")
		elseif row.tool == "run" then
			return t("unit.command", { count = #row.parts })
		elseif row.tool == "edit" then
			return t("unit.edit", { count = #row.parts })
		end
		return t("unit.tool", { count = #row.parts })
	end

	-- A bubble's widest at this pane: min(82%, 570.5), of the column inside its 24 pt sides.
	local function bubbleMax(width: number): number
		local content = math.max(160, width - 48)
		return math.min(BUBBLE_MAX, math.floor(content * 0.82))
	end

	local function gapFor(previous: string?, kind: string, first: boolean): number
		if first then
			-- The column's own 16 pt top is the room over the first row (style.rs timeline_top).
			return 0
		end
		if kind == "user" or previous == "user" then
			return GAP_L
		end
		if previous == "text" and (kind == "reasoning" or kind == "tools" or kind == "note") then
			return GAP_M
		end
		if kind == "text" and (previous == "reasoning" or previous == "tools" or previous == "note") then
			return GAP_M
		end
		return GAP_S
	end

	local function userRow(view: View, state: Chat, row: any, width: number, gap: number): UiNode
		local footer: { UiNode } = {}
		local moment = row.moment
		local meta = joinNonEmpty({
			if row.agent then capitalize(row.agent) else nil,
			if row.model then modelName(row.model) else nil,
			if moment and type(moment.created) == "number" then i18n:Date(moment.created, "time") else nil,
		}, " \u{b7} ")
		if meta ~= "" then
			table.insert(footer, ui.text(meta, META_CUT))
		end
		table.insert(footer, copyButton(view, state, "question", row.text, `copy-question:{state.id}`))
		return ui.col(PROMPT, { pt = gap }, {
			ui.row({ w = "full" :: UiSize }, {
				ui.spacer(),
				ui.row(BUBBLE, { key = "bubble", maxW = bubbleMax(width) }, { ui.text(row.text, BUBBLE_TEXT) }),
			}),
			ui.row(PROMPT_FOOTER, {
				ui.spacer(),
				ui.row({ minW = 0, shrink = true, gap = 8, align = "center" :: UiAlign }, footer),
			}),
		})
	end

	local function textRow(view: View, state: Chat, row: any, gap: number, streaming: boolean): UiNode
		local footer: { UiNode } = {}
		local meta = metaLine(row.meta)
		table.insert(footer, copyButton(view, state, "answer", row.text, `copy-answer:{state.id}`))
		if meta ~= "" then
			table.insert(footer, ui.text(meta, META_CUT))
		end
		return ui.col(ANSWER, { pt = gap }, {
			ui.markdown({ key = "md", source = row.text, size = 14, lineHeight = 22.4, w = "full" :: UiSize, selectable = true, streaming = streaming }),
			ui.row(ANSWER_FOOTER, { ui.box({ ml = -2 }, footer) }),
		})
	end

	local function arrow(open: boolean): UiNode
		return ui.row({ w = 16, h = 24, center = true, revealOnHover = true }, {
			ui.icon(if open then "chevron-down" else "chevron-right", ROW_ICON),
		})
	end

	local function reasoningRow(view: View, state: Chat, row: any, gap: number): UiNode
		local expanded = state.expanded[row.key] == true
		local label = if row.active
			then ui.shimmer(t("timeline.thinking"), ROW_LABEL)
			else ui.text(t("timeline.thought", { seconds = row.seconds or 1 }), ROW_LABEL)
		local children: { UiNode } = {
			ui.row(TRIGGER, { key = "trigger", onPress = toggle(view, state, row.key) }, {
				label,
				arrow(expanded),
			}),
		}
		if expanded and model.trim(row.text) ~= "" then
			table.insert(children, ui.col(DETAIL, {
				ui.markdown({ key = "thought", source = row.text, size = 13, lineHeight = 20, selectable = true, w = "full" :: UiSize }),
			}))
		end
		return ui.col({ w = "full" :: UiSize, pt = gap }, children)
	end

	local function toolsRow(view: View, state: Chat, row: any, gap: number): UiNode
		local expanded = state.expanded[row.key] == true
		local verb = t(`timeline.{row.tool}.{if row.active then "active" else "done"}`)
		local summary = toolSummary(row)
		local failed = false
		for _, part in row.parts do
			if type(part.state) == "table" and part.state.status == "error" then
				failed = true
			end
		end
		local head: { UiNode } = {
			if row.active then ui.shimmer(verb, ROW_LABEL) else ui.text(verb, ROW_LABEL),
			ui.text(summary, ROW_HINT),
		}
		if failed then
			table.insert(head, ui.text(t("tool.error"), { size = 12, lineHeight = 16, color = "status-danger" :: Color }))
		end
		table.insert(head, arrow(expanded))
		local children: { UiNode } = {
			ui.row(TRIGGER, { key = "trigger", onPress = toggle(view, state, row.key) }, head),
		}
		if expanded then
			local rows: { UiNode } = {}
			for index, part in row.parts do
				local input = if type(part.state) == "table" then part.state.input else nil
				local errored = type(part.state) == "table" and part.state.status == "error"
				table.insert(
					rows,
					ui.row(DETAIL_ROW, { key = `part:{index}` }, {
						ui.text(model.toolLabel(part.name or ""), DETAIL_NAME, { color = if errored then "status-danger" else "text-base" }),
						ui.text(model.toolHint(input), ROW_HINT),
					})
				)
			end
			table.insert(children, ui.col(DETAIL, rows))
		end
		return ui.col({ w = "full" :: UiSize, pt = gap }, children)
	end

	local function rowNode(view: View, state: Chat, row: any, width: number, gap: number, streaming: boolean): UiNode
		local kind = row.kind
		if kind == "user" then
			return userRow(view, state, row, width, gap)
		elseif kind == "text" then
			return textRow(view, state, row, gap, streaming)
		elseif kind == "reasoning" then
			return reasoningRow(view, state, row, gap)
		elseif kind == "tools" then
			return toolsRow(view, state, row, gap)
		elseif kind == "error" then
			return ui.text(row.text, {
				size = 13,
				lineHeight = 19.5,
				color = "status-danger" :: Color,
				selectable = true,
				wrap = true,
				pt = gap,
			})
		end
		-- A shell command or a synthetic note.
		if row.shell then
			return ui.text("$ " .. row.text, {
				size = 13,
				lineHeight = 20,
				mono = true,
				color = "text-base" :: Color,
				truncate = true,
				pt = gap,
			})
		end
		return ui.text(model.preview(row.text, 200), {
			size = 13,
			lineHeight = 20,
			color = "text-muted" :: Color,
			wrap = true,
			pt = gap,
		})
	end

	local function approvals(view: View, id: string, permissions: { any }): UiNode?
		if #permissions == 0 then
			return nil
		end
		local cards = {}
		for _, request in permissions do
			local requestId: string = request.id
			local resources = if type(request.resources) == "table" then table.concat(request.resources, ", ") else ""
			local detail = joinNonEmpty({ request.action, resources }, ": ")
			table.insert(
				cards,
				ui.frame({
					key = requestId,
					w = "full" :: UiSize,
					maxW = DOCK_W,
					fill = "surface-1" :: Color,
					border = "status-warning" :: Color,
					radius = 10,
					pad = 12,
					gap = 6,
				}, {
					ui.row({ gap = 6, align = "center" :: UiAlign }, {
						ui.icon("shield", { size = 14, color = "status-warning" :: Color }),
						ui.text(t("approval.title"), { size = 13, lineHeight = 16, weight = "medium" :: FontWeight, color = "text-strong" :: Color }),
					}),
					ui.text(model.preview(if request.message then request.message else detail, 240), {
						size = 13,
						lineHeight = 20,
						color = "text-muted" :: Color,
						wrap = true,
					}),
					ui.row({ gap = 6, wrap = true }, {
						ui.button({
							text = t("approval.once"),
							variant = "primary",
							size = "small",
							onPress = view:Handler(function()
								api.reply(id, requestId, "once")
							end),
						}),
						ui.button({
							text = t("approval.always"),
							variant = "neutral",
							size = "small",
							onPress = view:Handler(function()
								api.reply(id, requestId, "always")
							end),
						}),
						ui.button({
							text = t("approval.reject"),
							variant = "ghost",
							size = "small",
							onPress = view:Handler(function()
								api.reply(id, requestId, "reject")
							end),
						}),
					}),
				})
			)
		end
		return ui.col({ w = "full" :: UiSize, gap = 8 }, cards)
	end

	local function placeholder(view: View, titleKey: string, bodyKey: string): UiNode
		return ui.col({
			w = "full" :: UiSize,
			h = "full" :: UiSize,
			grow = 1,
			gap = 8,
			align = "center" :: UiAlign,
			pt = 48,
			px = 24,
		}, {
			ui.icon("comment", { size = 20, color = "icon-weak" :: Color }),
			ui.text(t(titleKey), { size = 14, lineHeight = 20, weight = "medium" :: FontWeight, color = "text-strong" :: Color, textAlign = "center" :: Align }),
			ui.text(t(bodyKey), { size = 13, lineHeight = 19.5, color = "text-muted" :: Color, textAlign = "center" :: Align, wrap = true, maxW = 360 }),
			ui.button({
				text = t("missing.new"),
				icon = "plus",
				variant = "neutral",
				size = "small",
				onPress = view:Handler(function()
					api.start()
				end),
			}),
		})
	end

	local function attachmentsRow(view: View, state: Chat): UiNode?
		if #state.paths == 0 then
			return nil
		end
		local chips = {}
		for index, path in state.paths do
			local remove = t("composer.remove", { name = path.name })
			table.insert(
				chips,
				ui.box(CHIP, { key = `path:{index}`, help = path.path, helpSide = "top" :: Side }, {
					ui.text(path.name, CHIP_TITLE),
					ui.row(CHIP_TYPE_ROW, { ui.text(typeLabel(path.name), CHIP_TYPE) }),
					ui.row(CHIP_REMOVE, {
						key = `remove:{index}`,
						label = remove,
						help = remove,
						onPress = view:Handler(function()
							api.detach(state.id, index)
						end),
					}, {
						ui.icon("close", { size = 12, color = "text-on-accent" :: Color }),
					}),
				})
			)
		end
		return ui.row(CHIPS, chips)
	end

	local function composer(view: View, state: Chat, info: any, running: boolean): UiNode
		local editor = editorFor(state)
		local draftEmpty = model.trim(editor:Text()) == ""
		local action
		if running and draftEmpty then
			action = ui.iconButton({
				key = "stop",
				icon = "stop",
				variant = "contrast",
				size = "small",
				w = 28,
				h = 28,
				label = t("composer.stop"),
				help = t("composer.stop"),
				onPress = view:Handler(function()
					api.stop(state.id)
				end),
			})
		else
			action = ui.iconButton({
				key = "send",
				icon = "arrow-up",
				variant = "contrast",
				size = "small",
				w = 28,
				h = 28,
				label = t("composer.send"),
				help = t("composer.send"),
				disabled = (draftEmpty and #state.paths == 0) or state.sending,
				onPress = view:Handler(function()
					api.send(state.id)
				end),
			})
		end
		local children: { UiNode } = {}
		local chips = attachmentsRow(view, state)
		if chips then
			table.insert(children, chips)
		end
		-- The prompt, in the session composer's box (`composer.rs` editor-pad): bare so the card is
		-- the only surface, 16 in from the start, 16 above and 8 below, Enter a line and Mod+Enter sending.
		-- A follow-up reads differently while a turn is still running, as the session composer does.
		table.insert(children, ui.field({
			key = `field:{state.id}`,
			editor = editor,
			placeholder = t(if running then "composer.placeholder.followUp" else "composer.placeholder"),
			label = t("composer.label"),
			variant = "bare",
			dir = "auto",
			w = "full" :: UiSize,
			minH = 44,
			pl = 16,
			pr = 12,
			pt = 16,
			pb = 8,
			multiline = true,
			readOnly = state.sending,
			onSubmit = view:Handler(function(ev: UiEvent)
				api.send(state.id, ev.text)
			end),
		}))
		local tools: { UiNode } = {
			ui.row(ADD, {
				key = "add:" .. state.id,
				label = t("composer.add"),
				help = t("composer.add"),
				onPress = view:Handler(function()
					api.attach(state.id)
				end),
			}, {
				ui.icon("plus", { size = 16, color = "icon-weak" :: Color }),
			}),
			ui.row(GHOST, {
				key = "agent:" .. state.id,
				label = t("agent.title"),
				help = t("agent.title"),
				onPress = view:Handler(function()
					api.pickAgent(state.id)
				end),
			}, {
				ui.text(agentName(info), GHOST_TEXT),
				ui.icon("chevron-down", ROW_ICON),
			}),
			ui.row(GHOST, {
				key = "model:" .. state.id,
				label = t("model.title"),
				help = t("model.title"),
				shrink = true,
				minW = 0,
				onPress = view:Handler(function()
					api.pickModel(state.id)
				end),
			}, {
				modelLabel(if type(info) == "table" then info.model else nil),
				ui.icon("chevron-down", ROW_ICON),
			}),
		}
		-- The effort's trigger, after the model's (pickers/view.rs triggers): only for a model that has efforts,
		-- and Default, the absence of a choice, only under the pointer as the session composer shows it.
		if #effortsOf(info) > 0 then
			local trigger = ui.row(GHOST, {
				key = "effort:" .. state.id,
				label = t("model.effort"),
				help = t("model.effort"),
				shrink = true,
				minW = 0,
				onPress = view:Handler(function()
					api.pickEffort(state.id)
				end),
			}, {
				ui.text(effortName(info), GHOST_TEXT),
				ui.icon("chevron-down", ROW_ICON),
			})
			if effortName(info) == t("model.default") then
				trigger = ui.row({ key = "effort-slot:" .. state.id, revealOnHover = true, shrink = true, minW = 0 }, { trigger })
			end
			table.insert(tools, trigger)
		end
		table.insert(tools, ui.spacer())
		table.insert(tools, action)
		table.insert(children, ui.row(TOOLBAR, tools))
		-- Empty space on the card — its padding, the strip's gutter, the toolbar's spacer — puts the keyboard in the
		-- prompt, as the session composer does (`editor.tsx` `preserve_focus_on_press`, `field-focus.tsx`).
		return ui.frame(CARD, {
			onPress = view:Handler(function()
				editor:Focus()
			end),
		}, children)
	end

	return function(view: View, props: PanelProps): UiNode?
		local id = props.instance
		if not id or id == "" then
			-- A narrow window's drawer, or a tab without a side chat behind it.
			return placeholder(view, "nochat.title", "nochat.body")
		end
		local state = api.chatFor(id)
		local info, infoStatus = api.infoFor(id)
		if infoStatus == "error" and not info then
			return placeholder(view, "missing.title", "missing.body")
		end
		local meta = model.readMeta(info) or state.meta
		local all = api.messagesFor(id)
		local loaded = state.messages ~= nil
		local visible = model.visibleMessages(all, meta)

		local open = lastAssistantOpen(all)
		-- An end event can be missed: once the newest reply completed and none is due, the turn is over.
		if state.busy and not open and loaded and state.due > 0 and os.clock() > state.due then
			state.busy = false
		end
		local running = state.sending or state.busy == true or open
		local rows = model.buildRows(visible.messages, running)
		local permissions = api.permissionsFor(id)
		local width = props.width
		local lang = t("tab.title")

		-- Timeline.
		local body: { UiNode } = {}
		if not loaded then
			table.insert(body, ui.row({ key = "loading", justify = "center", py = 16 }, { ui.loader() }))
		end
		local lastIndex = #rows
		local built = ui.each(rows, "key", function(row: any, index: number): MemoVersion
			local size = if row.kind == "tools" then #row.parts elseif type(row.text) == "string" then #row.text else 0
			local seconds = if row.meta then row.meta.seconds elseif row.seconds then row.seconds else 0
			local streaming = running and index == lastIndex
			local copied = if row.kind == "user" then state.copied.question == row.text
				elseif row.kind == "text" then state.copied.answer == row.text
				else false
			local at = if row.moment and type(row.moment.created) == "number" then row.moment.created else 0
			return `{size}|{row.active}|{seconds}|{at}|{state.expanded[row.key]}|{streaming}|{copied}|{math.floor(width / 40)}|{lang}`
		end, function(row: any, index: number): UiNode
			local streaming = running and index == lastIndex and row.kind == "text"
			local gap = gapFor(if index > 1 then rows[index - 1].kind else nil, row.kind, index == 1)
			return rowNode(view, state, row, width, gap, streaming)
		end)
		for _, node in built do
			table.insert(body, node)
		end
		-- Between the question and the first streamed part, the timeline's own "Thinking" line.
		local last = rows[#rows]
		local waiting = running
			and (last == nil or last.kind == "user" or (last.kind ~= "reasoning" and not (last.kind == "tools" and last.active)))
		if waiting then
			table.insert(body, ui.row({ key = "waiting", pt = if last then GAP_S else 0 }, {
				ui.shimmer(t("timeline.thinking"), { size = 13, lineHeight = 16, color = "text-muted" :: Color }),
			}))
		end

		local dock: { UiNode } = {}
		local cards = approvals(view, id, permissions)
		if cards then
			table.insert(dock, cards)
		end
		table.insert(dock, composer(view, state, info, running))
		local children: { UiNode } = {
			ui.col(SCROLL, {
				ui.col(CONTENT, body),
			}),
			ui.col(DOCK, dock),
		}
		return ui.col(ROOT, children)
	end
end

return M
