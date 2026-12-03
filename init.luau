--!strict
-- Side chat: forks the routed session into a side chat that opens beside it, drawn as a session page (timeline,
-- add, the agent and model pickers, Send/Stop) with a composer of its own. The main thread keeps working and never
-- sees what is asked there. Port of the opencode-sidechat Desktop GUI plugin's fork semantics.

local plugin = require("@opencode/plugin")
local ui = require("@opencode/ui")
local model = require("@self/model")
local chat = require("@self/chat")
local picker = require("@self/picker")

-- The instance panel that holds one tab per side chat; a tab's instance id is the fork's session id.
local PANEL = "chat"
-- While a reply is due, read the side chat this often in case the event stream does not carry it.
local POLL_SECONDS = 1.5
-- Coalesces bursts of streaming events into one read.
local EVENT_COALESCE = 0.25

return plugin.defineWindow(function(ctx)
	local i18n = ctx:GetService("I18n")
	local server = ctx:GetService("Server")
	local servers = ctx:GetService("Servers")
	local sessions = ctx:GetService("Sessions")
	local layout = ctx:GetService("Layout")
	local menu = ctx:GetService("Menu")
	local popover = ctx:GetService("Popover")
	local system = ctx:GetService("System")
	local toast = ctx:GetService("Toast")
	local store = ctx:GetService("Store")

	-- The composer pill a reader put away, per thread: how many side chats it had then. It comes back
	-- once the thread gets another one, or with "Show side chats".
	local hiddenPills = store:Value("hiddenPills", {})
	local function pillHidden(sessionId: string, count: number): boolean
		local all = hiddenPills:Get()
		local at = if type(all) == "table" then all[sessionId] else nil
		return type(at) == "number" and count <= at
	end
	local function setPillHidden(sessionId: string, count: number?)
		local all = hiddenPills:Get()
		local nextValue = table.clone(if type(all) == "table" then all else {})
		nextValue[sessionId] = count
		hiddenPills:Set(nextValue)
	end
	local cmajor, cminor = string.match(ctx.contract, "^(%d+)%.(%d+)")
	local canDismissPill = tonumber(cmajor) == 1 and (tonumber(cminor) or 0) >= 16
	-- System:PickFileAsync arrived in 1.15; before it, Add takes a path typed into a popover.
	local canPickFile = tonumber(cmajor) == 1 and (tonumber(cminor) or 0) >= 15
	-- The path field of the Add popover on hosts without a file picker.
	local attachPathEditor = ctx:CreateEditor("")

	local function t(key: string, args: { [string]: any }?): string
		return i18n:T(key, args)
	end

	-- Redraws whatever reads plugin state; its version goes into memo versions.
	local changed = ctx:CreateSignal()
	-- Bumped when the list of side chats on the server changes (one started, the sweep archived some).
	local listVersion = 0
	local disposed = false
	ctx.Disposing:Connect(function()
		disposed = true
	end)

	local ARCHIVED = "/api/session?archived=true&limit=200&order=desc"
	local ACTIVE = "/api/session?archived=false&limit=200&order=desc"

	local chats: { [string]: chat.Chat } = {}

	local function chatFor(id: string): chat.Chat
		local existing = chats[id]
		if existing then
			return existing
		end
		local created: chat.Chat = {
			id = id,
			version = 0,
			infoVersion = 0,
			busy = nil,
			sending = false,
			due = 0,
			completed = 0,
			scheduled = false,
			info = nil,
			messages = nil,
			meta = nil,
			editor = nil,
			expanded = {},
			paths = {},
			copied = {},
		}
		chats[id] = created
		return created
	end

	local function enc(text: string): string
		return server:EncodeUri(text)
	end

	-- One request; returns the decoded answer's payload, or nil and why it failed.
	local function request(method: HttpMethod, path: string, body: any?): (any, string?)
		local response = server:RequestAsync(method, path, body)
		if not response.ok then
			local reason = response.error
			if not reason or reason == "" then
				reason = `{response.status} {string.sub(response.text or "", 1, 200)}`
			end
			return nil, reason
		end
		return model.object(response.json), nil
	end

	local function refresh(id: string)
		local state = chatFor(id)
		state.version += 1
		changed:Fire()
	end

	-- Reads -------------------------------------------------------------------------------------------------

	-- The fork's session info, safe in a render or a tab list: a cached read that redraws when it lands.
	local function infoFor(id: string): (any, ResourceStatus)
		local state = chatFor(id)
		local resource = server:Resource(`/api/session/{enc(id)}`, state.infoVersion)
		if resource.status == "ready" and type(resource.json) == "table" then
			state.info = model.object(resource.json)
		end
		return state.info, resource.status
	end

	local function metaFor(id: string): model.Meta?
		local state = chatFor(id)
		local info = infoFor(id)
		return model.readMeta(info) or state.meta
	end

	-- The fork's newest messages, oldest first. A long parent is cut to the newest 100; `visibleMessages` then
	-- falls back to the fork time.
	local function messagesFor(id: string): ({ any }, ResourceStatus)
		local state = chatFor(id)
		local resource = server:Resource(`/api/session/{enc(id)}/message?limit=100&order=desc`, state.version)
		if resource.status == "ready" and type(resource.json) == "table" then
			local newest = model.items(resource.json)
			local ordered = table.create(#newest)
			for index = #newest, 1, -1 do
				table.insert(ordered, newest[index])
			end
			state.messages = ordered
		end
		return state.messages or {}, resource.status
	end

	local function permissionsFor(id: string): { any }
		local state = chatFor(id)
		local resource = server:Resource(`/api/session/{enc(id)}/permission`, state.version)
		if resource.status == "ready" then
			return model.items(resource.json)
		end
		return {}
	end

	-- Rune unarchives a fork while processing a prompt. Both lists can contain reopenable side chats.
	local function collectSideChats(parentId: string, archived: any, active: any): { any }
		local out, seen = {}, {}
		for _, list in { model.items(archived), model.items(active) } do
			for _, info in list do
				local meta = model.readMeta(info)
				if meta and meta.parent == parentId and type(info.id) == "string" and not seen[info.id] then
					seen[info.id] = true
					table.insert(out, { info = info, created = meta.created, id = info.id })
				end
			end
		end
		table.sort(out, function(a, b)
			return if a.created == b.created then a.id > b.id else a.created > b.created
		end)
		return out
	end

	local function sideChatsOf(parentId: string): { any }
		local archived = server:Resource(ARCHIVED, listVersion)
		local active = server:Resource(ACTIVE, listVersion)
		return collectSideChats(parentId, archived.json, active.json)
	end

	-- Actions -------------------------------------------------------------------------------------------------

	local function openChat(parentId: string, forkId: string, background: boolean?)
		layout:OpenPanel(PANEL, { sessionId = parentId, instance = forkId, background = background })
	end

	-- The server makes a side chat active for a prompt. Put it back when that turn has ended.
	local function archiveAfterTurn(state: chat.Chat)
		if state.archiveScheduled or disposed then
			return
		end
		local serverKey = servers:Current()
		state.archiveScheduled = true
		task.delay(EVENT_COALESCE, function()
			state.archiveScheduled = false
			if disposed or state.sending or state.busy or servers:Current() ~= serverKey then
				return
			end
			local _, err = request("PATCH", `/api/session/{enc(state.id)}`, { archived = true })
			if not err and not disposed then
				state.infoVersion += 1
				listVersion += 1
				changed:Fire()
			end
		end)
	end

	-- Names the tab and the session after the first question, so both read like what was asked.
	local function nameAfter(id: string, text: string)
		local state = chatFor(id)
		local meta = metaFor(id)
		if not meta or meta.asked then
			return
		end
		local asked = model.preview(text, 80)
		local named: model.Meta = { parent = meta.parent, after = meta.after, created = meta.created, asked = asked }
		state.meta = named
		local metadata = model.withMeta(state.info and state.info.metadata, named)
		local _, err = request("PATCH", `/api/session/{enc(id)}`, {
			title = t("session.title", { title = model.preview(text, 60) }),
			metadata = metadata,
		})
		if not err then
			state.infoVersion += 1
			listVersion += 1
			changed:Fire()
		end
	end

	local function send(id: string, value: string?)
		local state = chatFor(id)
		local text = model.trim(value or (state.editor and state.editor:Text()) or "")
		local paths = state.paths
		if (text == "" and #paths == 0) or state.sending then
			return
		end
		state.sending = true
		if state.editor then
			state.editor:SetText("")
		end
		changed:Fire()
		-- The prompt's body: its files go by path, and metadata.displayText keeps the bubble reading what
		-- was typed rather than the "Attached file:" lines the server adds for the model (Prompt::body_with).
		local body: { [string]: any } = { text = text }
		if #paths > 0 then
			body.attachments = paths
			body.metadata = { displayText = text, attachments = paths }
		end
		local completed = state.completed
		local serverKey = servers:Current()
		local _, err = request("POST", `/api/session/{enc(id)}/prompt`, body)
		state.sending = false
		if disposed or servers:Current() ~= serverKey then
			return
		end
		if err then
			if state.editor and state.editor:Text() == "" then
				state.editor:SetText(text)
			end
			toast:Show({ title = t("toast.send"), description = err, variant = "error" })
			changed:Fire()
			return
		end
		if #paths > 0 then
			state.paths = {}
		end
		if state.completed == completed then
			state.busy = true
			state.due = os.clock() + 45
		else
			archiveAfterTurn(state)
		end
		refresh(id)
		nameAfter(id, text)
	end

	local function stop(id: string)
		local _, err = request("POST", `/api/session/{enc(id)}/interrupt`)
		if err then
			toast:Show({ title = t("toast.stop"), description = err, variant = "error" })
		end
		refresh(id)
	end

	local function reply(id: string, requestId: string, decision: string)
		local _, err =
			request("POST", `/api/session/{enc(id)}/permission/{enc(requestId)}/reply`, { decision = decision })
		if err then
			toast:Show({ title = t("toast.send"), description = err, variant = "error" })
		end
		refresh(id)
	end

	local function capitalize(text: string): string
		if text == "" then
			return ""
		end
		return text:sub(1, 1):upper() .. text:sub(2)
	end

	-- Files the server reads by path: the type says how the chip and the model read them, when a name says it.
	local MIME = {
		md = "text/markdown",
		txt = "text/plain",
		log = "text/plain",
		json = "application/json",
		jsonl = "application/jsonl",
		toml = "application/toml",
		yaml = "application/yaml",
		yml = "application/yaml",
		csv = "text/csv",
		xml = "application/xml",
		html = "text/html",
		css = "text/css",
		js = "text/javascript",
		jsx = "text/javascript",
		ts = "text/typescript",
		tsx = "text/typescript",
		py = "text/x-python",
		go = "text/x-go",
		rs = "text/x-rust",
		luau = "text/x-luau",
		lua = "text/x-lua",
		sh = "text/x-sh",
		ps1 = "text/x-powershell",
		png = "image/png",
		jpg = "image/jpeg",
		jpeg = "image/jpeg",
		gif = "image/gif",
		webp = "image/webp",
		svg = "image/svg+xml",
		pdf = "application/pdf",
		zip = "application/zip",
	}

	-- Adds a path to a side chat's next prompt; the server reads the file by path.
	local function addPath(state: chat.Chat, raw: string): boolean
		local path = model.trim(raw)
		if path == "" then
			return false
		end
		local name = string.match(path, "([^/\\]+)$") or path
		local extension = string.lower(string.match(name, "%.([%w]+)$") or "")
		table.insert(state.paths, { name = name, mime = MIME[extension] or "application/octet-stream", path = path })
		changed:Fire()
		return true
	end

	-- The composer's Add: a file from the system's picker where the host has one, else a path typed into the
	-- plugin's popover. Both end in `addPath`.
	local function attach(id: string)
		local state = chatFor(id)
		if state.sending then
			return
		end
		if not canPickFile then
			attachPathEditor:SetText("")
			popover:Open({ id = "attach", anchorKey = `add:{id}`, triggerKey = `add:{id}`, data = { chatId = id } })
			return
		end
		local picked = system:PickFileAsync(t("composer.add"))
		if picked.error and picked.error ~= "" then
			toast:Show({ title = t("composer.attachFailed"), description = picked.error, variant = "error" })
			return
		end
		if not picked.path or picked.path == "" then
			return
		end
		addPath(state, picked.path)
	end

	local function detach(id: string, index: number)
		local state = chatFor(id)
		if state.paths[index] then
			table.remove(state.paths, index)
			changed:Fire()
		end
	end

	-- The server's agents, read once per server, for the composer's agent picker (/api/agent).
	local agentsByServer: { [string]: { any } } = {}
	local function agentsFor(): { any }
		local key = servers:Current() or "local"
		local cached = agentsByServer[key]
		if cached then
			return cached
		end
		local list, err = request("GET", "/api/agent")
		if err then
			return {}
		end
		local out = {}
		for _, agent in model.items(list) do
			if type(agent) == "table" and type(agent.id) == "string" and agent.mode ~= "subagent" and agent.hidden ~= true then
				table.insert(out, agent)
			end
		end
		agentsByServer[key] = out
		return out
	end

	-- The composer's agent picker: the app's menu beside the trigger, the session switched to the picked agent
	-- (session.switchAgent: POST /api/session/:id/agent).
	local function pickAgent(id: string)
		local state = chatFor(id)
		local info = state.info
		local current = if type(info) == "table" and type(info.agent) == "string" and info.agent ~= "" then info.agent else "build"
		local items = {}
		for _, agent in agentsFor() do
			table.insert(items, { id = agent.id, title = capitalize(agent.id), checked = agent.id == current })
		end
		if #items == 0 then
			return
		end
		local picked = menu:OpenAsync({ anchorKey = `agent:{id}`, label = t("agent.title"), items = items })
		if not picked or picked == current then
			return
		end
		local _, err = request("POST", `/api/session/{enc(id)}/agent`, { agent = picked })
		if err then
			toast:Show({ title = t("agent.failed"), description = err, variant = "error" })
			return
		end
		state.infoVersion += 1
		changed:Fire()
	end

	-- The composer's model picker: the app's Select model dialog, drawn by the plugin (search, provider sections,
	-- the session's model checked, and its efforts on a second step). `session.switchModel` does the switch.
	local modelPicker = picker.create({
		ctx = ctx,
		t = t,
		changed = changed,
		chatFor = chatFor,
		infoFor = infoFor,
	})
	modelPicker.mount()
	local function pickModel(id: string)
		modelPicker.open(id)
	end

	--[[
		Forks the routed session into a side chat: the fork carries the whole conversation as context, opens beside
		it with a composer of its own, and the main thread keeps working without ever seeing it. With `question`, it
		is asked right away (`/side <question>`).
	]]
	local starting = false
	local function start(question: string?)
		local routed = sessions:Routed()
		if not routed then
			toast:Info(t("toast.noSession"))
			return
		end
		if starting then
			return
		end
		starting = true
		local busy = toast:Show({ title = t("toast.starting"), variant = "loading", persistent = true })
		local function finish()
			busy:Dismiss()
			starting = false
		end
		local function fail(err: string?)
			finish()
			toast:Show({ title = t("toast.failed"), description = err, variant = "error" })
		end

		local head, headErr = request("GET", `/api/session/{enc(routed.id)}/message?limit=1&order=desc`)
		if headErr then
			return fail(headErr)
		end
		if #model.items(head) == 0 then
			finish()
			toast:Show({ title = t("toast.empty"), description = t("toast.empty.body") })
			return
		end
		local fork, forkErr = request("POST", `/api/session/{enc(routed.id)}/fork`, {})
		if forkErr or type(fork) ~= "table" or type(fork.id) ~= "string" then
			return fail(forkErr)
		end
		local forkId: string = fork.id
		-- Everything up to the fork's last message is inherited context; the tab shows what comes after.
		local tail = request("GET", `/api/session/{enc(forkId)}/message?limit=1&order=desc`)
		local last = model.items(tail)[1]
		local meta: model.Meta = {
			parent = routed.id,
			after = if last and type(last.id) == "string" then last.id else nil,
			created = model.now(),
		}
		local parentTitle = if routed.title ~= "" then routed.title else t("session.untitled")
		local title = t("session.title", { title = model.preview(parentTitle, 60) })
		local metadata = model.withMeta(fork.metadata, meta)
		-- Archived: a side chat stays out of the session list; it lives under its parent in this panel.
		local _, patchErr = request("PATCH", `/api/session/{enc(forkId)}`, {
			title = title,
			metadata = metadata,
			archived = true,
		})
		if patchErr then
			return fail(patchErr)
		end
		local state = chatFor(forkId)
		state.meta = meta
		fork.title = title
		fork.metadata = metadata
		state.info = fork
		listVersion += 1
		finish()
		openChat(routed.id, forkId)
		changed:Fire()
		if question and model.trim(question) ~= "" then
			send(forkId, question)
		end
	end

	-- Reopens the routed session's side chats as tabs, the newest selected. Starts one when there is none.
	local function showAll()
		local routed = sessions:Routed()
		if not routed then
			toast:Info(t("toast.noSession"))
			return
		end
		local serverKey = servers:Current()
		local archived, archivedErr = request("GET", ARCHIVED)
		if disposed or servers:Current() ~= serverKey then
			return
		end
		local active, activeErr = request("GET", ACTIVE)
		if disposed or servers:Current() ~= serverKey then
			return
		end
		local found = collectSideChats(routed.id, archived, active)
		local err = archivedErr or activeErr
		if #found == 0 then
			if err then
				toast:Show({ title = t("toast.failed"), description = err, variant = "error" })
			elseif sessions:Routed() and sessions:Routed().id == routed.id then
				start()
			end
			return
		end
		for index = #found, 1, -1 do
			openChat(routed.id, found[index].id, index > 1)
		end
	end

	--[[
		Side chats made before they were archived on creation (or unarchived by hand) leave the session list again:
		once per server, archive every unarchived session that carries side chat metadata.
	]]
	local swept: { [string]: boolean } = {}
	local function sweep()
		local key = servers:Current() or "local"
		if disposed or swept[key] or not server:CanWrite() then
			return
		end
		swept[key] = true
		local list, err = request("GET", ACTIVE)
		if err then
			swept[key] = nil
			return
		end
		local archived = 0
		for _, info in model.items(list) do
			if disposed or (servers:Current() or "local") ~= key then
				swept[key] = nil
				return
			end
			local isArchived = type(info.time) == "table" and info.time.archived ~= nil
			local session = type(info.id) == "string" and sessions:Get(info.id) or nil
			if model.readMeta(info) and not isArchived and not (session and session.busy) then
				local _, patchErr = request("PATCH", `/api/session/{enc(info.id)}`, { archived = true })
				if not patchErr then
					archived += 1
				end
			end
		end
		if archived > 0 then
			listVersion += 1
			changed:Fire()
		end
	end
	task.delay(4, sweep)
	sessions.RoutedChanged:Connect(function()
		task.delay(1, sweep)
	end)

	-- Live updates ------------------------------------------------------------------------------------------

	local DONE = {
		["session.execution.succeeded"] = true,
		["session.execution.failed"] = true,
		["session.execution.interrupted"] = true,
		["session.idle"] = true,
	}
	server:OnEvent("session."):Connect(function(event: ServerEvent)
		if disposed or event.serverId ~= (servers:Current() or "local") then
			return
		end
		local id = model.eventSession(event.data)
		if not id then
			return
		end
		if event.type == "session.created" or event.type == "session.archived" or event.type == "session.unarchived"
			or event.type == "session.deleted" or event.type == "session.metadata.updated" then
			listVersion += 1
			changed:Fire()
		end
		local state = chats[id]
		if not state then
			return
		end
		if event.type == "session.execution.started" then
			state.busy = true
		elseif DONE[event.type] then
			state.busy = false
			state.due = 0
			state.completed += 1
			if state.meta or model.readMeta(state.info) then
				archiveAfterTurn(state)
			end
		end
		if event.type == "session.renamed" or event.type == "session.metadata.updated" then
			state.infoVersion += 1
		end
		if state.scheduled then
			return
		end
		state.scheduled = true
		task.delay(EVENT_COALESCE, function()
			state.scheduled = false
			if not disposed then
				refresh(id)
			end
		end)
	end)

	-- A fallback for when the event stream does not carry the fork: while a reply is due, read it now and then.
	task.spawn(function()
		while not disposed do
			task.wait(POLL_SECONDS)
			if disposed then break end
			local now = os.clock()
			for id, state in chats do
				if state.due > 0 and now <= state.due + POLL_SECONDS then
					refresh(id)
				end
			end
		end
	end)

	-- Contributions -----------------------------------------------------------------------------------------

	local render = chat.create({
		ctx = ctx,
		t = t,
		changed = changed,
		chatFor = chatFor,
		infoFor = infoFor,
		metaFor = metaFor,
		messagesFor = messagesFor,
		permissionsFor = permissionsFor,
		send = send,
		stop = stop,
		reply = reply,
		start = start,
		attach = attach,
		detach = detach,
		pickAgent = pickAgent,
		pickModel = pickModel,
		pickEffort = modelPicker.openEffort,
		variantsFor = modelPicker.variants,
	})

	ctx:AddPanel({
		id = PANEL,
		title = t("panel.title"),
		description = t("panel.description"),
		icon = "comment",
		width = 460,
		-- Side chats open from the command, the + menu item and the composer pill, which fork first.
		launcher = false,
		list = function(_sessionId: string, open: { string }): { PanelTab }
			-- Each untitled side chat's number comes from when it was made, not from its place in the strip, so a
			-- dragged tab keeps its label.
			local entries = {}
			for position, id in open do
				local meta = metaFor(id)
				-- Taskgraph opens a subagent here: it has no side chat metadata, so its own title
				-- names the tab instead of the generic "Side chat".
				local info = infoFor(id)
				table.insert(entries, {
					id = id,
					meta = meta,
					infoTitle = if type(info) == "table" and type(info.title) == "string" then info.title else "",
					created = if meta then meta.created else math.huge,
					position = position,
				})
			end
			local ranked = table.clone(entries)
			table.sort(ranked, function(a, b)
				if a.created ~= b.created then
					return a.created < b.created
				end
				return a.position < b.position
			end)
			local rank: { [string]: number } = {}
			for index, entry in ranked do
				rank[entry.id] = index
			end
			local tabs: { PanelTab } = {}
			for _, entry in entries do
				local title
				if entry.meta and entry.meta.asked then
					title = model.preview(entry.meta.asked, 26)
				elseif not entry.meta and entry.infoTitle ~= "" then
					title = model.preview(entry.infoTitle, 26)
				elseif rank[entry.id] > 1 then
					title = t("tab.numbered", { n = rank[entry.id] })
				else
					title = t("tab.title")
				end
				table.insert(tabs, { instance = entry.id, title = title, icon = "comment" })
			end
			return tabs
		end,
		render = render,
	})

	ctx:AddCommand({
		id = "new",
		title = t("command.new"),
		description = t("command.description"),
		keywords = "side chat fork aside lateral pregunta bifurcar",
		group = t("group"),
		section = "session",
		bind = "mod+alt+s",
		requiresSession = true,
		slash = { name = "side", arguments = true },
		run = function(input: string?)
			start(input)
		end,
	})

	ctx:AddCommand({
		id = "show",
		title = t("command.show"),
		description = t("command.show.description"),
		keywords = "side chat show reveal restore tabs mostrar lateral",
		group = t("group"),
		section = "session",
		bind = "mod+alt+shift+s",
		requiresSession = true,
		run = function()
			local routed = sessions:Routed()
			if routed then
				setPillHidden(routed.id, nil)
			end
			showAll()
		end,
	})

	ctx:AddMenuItem({
		menu = "session.panel",
		id = "new",
		-- Last in the + / New tab list, after the app's own panels and the other plugins.
		order = 90,
		title = t("menu.title"),
		icon = "comment",
		keybind = `{ctx.id}.new`,
		run = function()
			task.spawn(start)
		end,
	})

	-- Hosts before 1.15 have no System:PickFileAsync: Add asks for the server path in a popover instead.
	ctx:AddPopover({
		id = "attach",
		title = t("composer.add"),
		width = 320,
		render = function(view: View, props: PopoverProps): UiNode?
			local data = props.data
			local chatId = if type(data) == "table" and type(data.chatId) == "string" then data.chatId else nil
			if not chatId then
				return nil
			end
			local state = chatFor(chatId)
			local function add()
				if addPath(state, attachPathEditor:Text()) then
					attachPathEditor:SetText("")
					popover:Close()
				else
					toast:Info(t("composer.pathRequired"))
				end
			end
			return ui.col({ w = "full" :: UiSize, p = 12, gap = 8 }, {
				ui.field({
					editor = attachPathEditor,
					placeholder = t("composer.attachPath"),
					label = t("composer.attachPath"),
					variant = "default",
					w = "full" :: UiSize,
					onSubmit = view:Handler(add),
				}),
				ui.row({ justify = "end", gap = 6 }, {
					ui.button({
						text = t("composer.addFile"),
						variant = "primary",
						size = "small",
						onPress = view:Handler(add),
					}),
				}),
			})
		end,
	})

	-- Above the composer of a thread that has side chats: their list, to bring a closed tab back, and a new one.
	local pillSpec: any = {
		id = "chats",
		show = function(props: ComposerPillProps): ComposerPillView?
			local found = sideChatsOf(props.sessionId)
			if #found == 0 or pillHidden(props.sessionId, #found) then
				return nil
			end
			local rows: { ComposerPillRow } = {}
			for _, entry in found do
				local info = entry.info
				local meta = model.readMeta(info)
				local forkId: string = info.id
				table.insert(rows, {
					id = forkId,
					label = if meta and meta.asked then model.preview(meta.asked, 40) else model.preview(info.title, 40),
					icon = "comment",
					run = function()
						openChat(props.sessionId, forkId)
					end,
				})
			end
			table.insert(rows, {
				id = "new",
				label = t("pill.new"),
				icon = "plus",
				run = function()
					task.spawn(start)
				end,
			})
			-- Hosts without the capsule's close button (contract < 1.16) put it away from the menu.
			if not canDismissPill then
				local count = #found
				table.insert(rows, {
					id = "hide",
					label = t("pill.hide"),
					icon = "close",
					run = function()
						setPillHidden(props.sessionId, count)
					end,
				})
			end
			return { label = t("pill.label", { count = #found }), icon = "comment", rows = rows }
		end,
	}
	if canDismissPill then
		pillSpec.dismiss = function(props: ComposerPillProps)
			setPillHidden(props.sessionId, #sideChatsOf(props.sessionId))
		end
	end
	-- ctx:AddComposerPill(pillSpec)  -- disabled on purpose: side chats stay in Tasks / + menu, no composer chip

	-- Labels come from the catalog: redraw memoized rows when the language changes.
	i18n.Changed:Connect(function()
		changed:Fire()
	end)
end)
