--!strict
-- Pure side chat logic, ported from opencode-sidechat's model.ts: metadata, previews, which messages a side chat
-- shows, and the timeline rows it draws. Nothing here touches the host, so it is safe to call from a render.

local M = {}

-- Kept in the forked session's own metadata, so a side chat survives reloads and app updates.
M.META_KEY = "sidechat"

export type Meta = {
	parent: string,
	-- The last message the fork inherited: everything up to it is the parent's history.
	after: string?,
	created: number,
	-- The first question, once asked: names the tab and the session.
	asked: string?,
}

-- Milliseconds since the Unix epoch. `os.time` has second precision, which is enough for ordering side chats.
function M.now(): number
	return os.time() * 1000
end

local function trim(text: string): string
	return (string.gsub(text, "^%s+", ""):gsub("%s+$", ""))
end

local function trimEnd(text: string): string
	return (string.gsub(text, "%s+$", ""))
end

local function trimStart(text: string): string
	return (string.gsub(text, "^%s+", ""))
end

local function startsWith(text: string, prefix: string): boolean
	return string.sub(text, 1, #prefix) == prefix
end

M.trim = trim

-- A one-line preview of a text, for tab titles and the session title. Counts characters, not bytes.
function M.preview(text: string?, max: number?): string
	local limit = max or 48
	local line = trim((string.gsub(text or "", "%s+", " ")))
	local length = utf8.len(line)
	if not length then
		-- Not valid UTF-8: fall back to bytes.
		if #line <= limit then
			return line
		end
		return trimEnd(string.sub(line, 1, limit - 1)) .. "…"
	end
	if length <= limit then
		return line
	end
	local stop = utf8.offset(line, limit) :: number
	return trimEnd(string.sub(line, 1, stop - 1)) .. "…"
end

-- The side chat metadata of a session's info (`GET /api/session/:id`), or nil when it is not a side chat.
function M.readMeta(info: any): Meta?
	if type(info) ~= "table" or type(info.metadata) ~= "table" then
		return nil
	end
	local raw = info.metadata[M.META_KEY]
	if type(raw) ~= "table" or type(raw.parent) ~= "string" then
		return nil
	end
	return {
		parent = raw.parent,
		after = if type(raw.after) == "string" then raw.after else nil,
		created = if type(raw.created) == "number" then raw.created else 0,
		asked = if type(raw.asked) == "string" and raw.asked ~= "" then raw.asked else nil,
	}
end

-- Plain data for the server: the metadata table of a session with this side chat metadata laid over it.
function M.withMeta(metadata: any, meta: Meta): { [string]: any }
	local out = {}
	if type(metadata) == "table" then
		for key, value in metadata do
			out[key] = value
		end
	end
	out[M.META_KEY] = {
		parent = meta.parent,
		after = meta.after,
		created = meta.created,
		asked = meta.asked,
	}
	return out
end

-- Message kinds a side chat shows; switches, idles and compactions stay out of a short side conversation.
local SHOWN = { user = true, assistant = true, synthetic = true, shell = true }

-- The server's note to the model that the conversation was forked: context for the model, not for the reader.
function M.isForkNotice(message: any): boolean
	if type(message.id) == "string" and startsWith(message.id, "msg_fork_notice") then
		return true
	end
	return message.type == "synthetic"
		and type(message.text) == "string"
		and startsWith(trimStart(message.text), "<fork-notice>")
end

-- A turn the server could not run ends in an idle with outcome "failed" and no assistant reply: show why.
function M.failedIdle(message: any): boolean
	return message.type == "idle" and message.outcome == "failed"
end

function M.idleError(message: any): string
	local errors = {}
	if type(message.error) == "table" then
		errors = if message.error[1] ~= nil then message.error else { message.error }
	end
	local texts = {}
	for _, err in errors do
		if type(err) == "table" and type(err.message) == "string" and err.message ~= "" then
			table.insert(texts, err.message)
		end
	end
	return table.concat(texts, "\n")
end

local function shown(message: any): boolean
	return (SHOWN[message.type] == true or M.failedIdle(message)) and not M.isForkNotice(message)
end

local function created(message: any): number
	return if type(message.time) == "table" and type(message.time.created) == "number" then message.time.created else 0
end

export type Visible = {
	-- The side chat's own messages, oldest first.
	messages: { any },
	-- How many inherited messages are hidden; nil when the boundary is not in the loaded window.
	inherited: number?,
}

-- Splits a forked session's messages (oldest first) into the inherited history and the side conversation. The
-- boundary is matched by id; when it is outside the loaded window (a long parent), messages made after the fork show.
function M.visibleMessages(all: { any }, meta: Meta?): Visible
	local out = {}
	if not meta then
		for _, message in all do
			if shown(message) then
				table.insert(out, message)
			end
		end
		return { messages = out, inherited = 0 }
	end
	local boundary = 0
	if meta.after then
		for index, message in all do
			if message.id == meta.after then
				boundary = index
				break
			end
		end
	end
	for index, message in all do
		local own
		if boundary > 0 then
			own = index > boundary
		elseif meta.after then
			own = created(message) >= meta.created
		else
			own = true
		end
		if own and shown(message) then
			table.insert(out, message)
		end
	end
	local inherited: number? = 0
	if boundary > 0 then
		inherited = boundary
	elseif meta.after then
		inherited = nil
	end
	return { messages = out, inherited = inherited }
end

-- The first thing the user asked in the side chat, if anything yet.
function M.firstQuestion(messages: { any }): string
	for _, message in messages do
		if message.type == "user" then
			return message.text or ""
		end
	end
	return ""
end

-- A tool call's short label: its name without an MCP server prefix.
function M.toolLabel(name: string): string
	local last = name
	for part in string.gmatch((string.gsub(name, "__", ".")), "[^%.]+") do
		last = part
	end
	return if last ~= "" then last else name
end

local RUN = { "bash", "shell", "command", "exec", "run", "terminal", "powershell" }
local EDIT = { "edit", "write", "patch", "multiedit", "apply" }
local UNITS = {
	{ { "websearch", "web_search", "search_web" }, "web" },
	{ { "webfetch", "fetch", "browse", "url" }, "page" },
	{ { "skill" }, "skill" },
	{ { "grep", "glob", "search", "find", "list", "ls", "codesearch" }, "search" },
	{ { "read", "view", "cat", "open" }, "file" },
}

local function contains(text: string, words: { string }): boolean
	for _, word in words do
		if string.find(text, word, 1, true) then
			return true
		end
	end
	return false
end

-- What a tool counts as inside an "Explored" group: file, search, page, web or skill.
function M.exploreUnit(name: string): string?
	local label = string.lower(M.toolLabel(name))
	for _, unit in UNITS do
		if contains(label, unit[1]) then
			return unit[2]
		end
	end
	return nil
end

-- explore, run, edit or other.
function M.toolKind(name: string): string
	local label = string.lower(M.toolLabel(name))
	for _, word in RUN do
		if startsWith(label, word) then
			return "run"
		end
	end
	if contains(label, EDIT) then
		return "edit"
	end
	return if M.exploreUnit(name) then "explore" else "other"
end

local function toolActive(part: any): boolean
	local status = type(part.state) == "table" and part.state.status
	return status == "running" or status == "streaming"
end
M.toolActive = toolActive

local function round(value: number): number
	return math.floor(value + 0.5)
end

--[[
	Timeline rows, grouped as OpenCode's own timeline groups a turn: reasoning as "Thought 7s", consecutive tool calls
	of one kind as "Explored 5 pages, 1 skill", and text with the turn's meta under its last part.
	Row fields: kind (user | reasoning | tools | text | error | note), key, gap ("l" | "m"), and per kind:
	text, seconds, active, tool, parts, meta = { agent, model, seconds, speed? }, shell.
]]
function M.buildRows(messages: { any }, running: boolean): { any }
	local rows = {}
	local turnUser: any = nil
	local turnStart = 0
	local turnRows = {}
	local lastAssistant: any = nil

	local function closeTurn(open: boolean)
		if turnUser and lastAssistant then
			-- The prompt's own choice when the server kept it, else the step that answered it.
			if not turnUser.agent then
				turnUser.agent = lastAssistant.agent
			end
			if not turnUser.model then
				turnUser.model = lastAssistant.model
			end
		end
		if not open and lastAssistant then
			local text = nil
			for index = #turnRows, 1, -1 do
				if turnRows[index].kind == "text" then
					text = turnRows[index]
					break
				end
			end
			local time = lastAssistant.time or {}
			local finished = time.completed
			if text and type(finished) == "number" then
				local start = if turnUser then turnStart else (time.created or finished)
				local streamStart = time.firstToken or time.created or finished
				local output = if type(lastAssistant.tokens) == "table" then (lastAssistant.tokens.output or 0) else 0
				local span = (finished - streamStart) / 1000
				text.meta = {
					agent = lastAssistant.agent,
					model = lastAssistant.model,
					seconds = math.max(1, round((finished - start) / 1000)),
					speed = if output > 0 and span > 0.2 then round(output / span * 10) / 10 else nil,
				}
			end
		end
		turnUser = nil
		turnRows = {}
		lastAssistant = nil
		turnStart = 0
	end

	local function push(row: any)
		table.insert(rows, row)
		table.insert(turnRows, row)
	end

	for _, message in messages do
		local kind = message.type
		if kind == "user" then
			closeTurn(false)
			local display = if type(message.metadata) == "table" and type(message.metadata.displayText) == "string"
				then message.metadata.displayText
				else nil
			local row = {
				kind = "user",
				key = message.id,
				-- The words typed, not the "Attached file:" lines the server adds for the model.
				text = if display and display ~= "" then display else (message.text or ""),
				gap = "l",
				-- The footer under a prompt: when it was asked, and the agent and model it went with.
				moment = if type(message.time) == "table" then message.time else nil,
				agent = if type(message.agent) == "string" and message.agent ~= "" then message.agent else nil,
				model = if type(message.model) == "table" then message.model else nil,
			}
			table.insert(rows, row)
			turnUser = row
			turnStart = created(message)
		elseif kind == "assistant" then
			lastAssistant = message
			local time = message.time or {}
			for index, part in (message.content or {}) :: { any } do
				local key = `{message.id}:{index}`
				if part.type == "reasoning" then
					local partTime = part.time or {}
					local finished = partTime.completed or time.completed
					local active = finished == nil and running
					local body = part.text or ""
					if trim(body) ~= "" or active then
						local start = partTime.created or time.created or 0
						push({
							kind = "reasoning",
							key = key,
							text = body,
							active = active,
							gap = "m",
							seconds = if finished then math.max(1, round((finished - start) / 1000)) else nil,
						})
					end
				elseif part.type == "tool" then
					local toolKind = M.toolKind(part.name or "")
					local previous = turnRows[#turnRows]
					if previous and previous.kind == "tools" and previous.tool == toolKind then
						table.insert(previous.parts, part)
						previous.active = previous.active or toolActive(part)
					else
						push({ kind = "tools", key = key, tool = toolKind, parts = { part }, active = toolActive(part), gap = "m" })
					end
				elseif type(part.text) == "string" and trim(part.text) ~= "" then
					push({ kind = "text", key = key, text = part.text, gap = "m" })
				end
			end
			if type(message.error) == "table" then
				push({ kind = "error", key = `{message.id}:error`, text = message.error.message or "", gap = "m" })
			end
		elseif kind == "shell" then
			push({ kind = "note", key = message.id, text = message.command or "", shell = true, gap = "m" })
		elseif kind == "synthetic" then
			local description = message.description
			local text = if type(description) == "string" and description ~= "" then description else (message.text or "")
			push({ kind = "note", key = message.id, text = text, shell = false, gap = "m" })
		elseif M.failedIdle(message) then
			push({ kind = "error", key = `{message.id}:error`, text = M.idleError(message), gap = "m" })
		end
	end
	closeTurn(running)

	-- The first row of a turn sits further from the question than the rows inside it, as in the main timeline.
	for index, row in rows do
		if row.kind == "user" or index == 1 or rows[index - 1].kind == "user" then
			row.gap = "l"
		end
	end
	return rows
end

-- Counts of an "Explored" group's tools by what they touched, in the order the main timeline lists them.
function M.exploreCounts(parts: { any }): { { any } }
	local counts: { [string]: number } = {}
	for _, part in parts do
		local unit = M.exploreUnit(part.name or "") or "file"
		counts[unit] = (counts[unit] or 0) + 1
	end
	local out = {}
	for _, unit in { "web", "page", "search", "file", "skill" } do
		if counts[unit] then
			table.insert(out, { unit, counts[unit] })
		end
	end
	return out
end

local HINT_KEYS = { "description", "filePath", "path", "command", "pattern", "query", "url", "file" }
local PATH_KEYS = { filePath = true, path = true, file = true }

-- The one input detail that says what a tool call is about, such as the file it reads.
function M.toolHint(input: any): string
	if type(input) ~= "table" then
		return ""
	end
	for _, key in HINT_KEYS do
		local value = input[key]
		if type(value) == "string" and trim(value) ~= "" then
			local text = value
			if PATH_KEYS[key] then
				text = string.match(value, "([^\\/]+)[\\/]*$") or value
			end
			return M.preview(text, 60)
		end
	end
	return ""
end

-- The session a server event is about, from the shapes its payloads carry.
function M.eventSession(data: any): string?
	if type(data) ~= "table" then
		return nil
	end
	if type(data.sessionID) == "string" then
		return data.sessionID
	end
	for _, key in { "info", "message", "part", "session" } do
		local value = data[key]
		if type(value) == "table" then
			if type(value.sessionID) == "string" then
				return value.sessionID
			end
			if (key == "info" or key == "session") and type(value.id) == "string" and startsWith(value.id, "ses_") then
				return value.id
			end
		end
	end
	return nil
end

-- A server list answer's items: `{ "data": [...] }` or `[...]`.
function M.items(json: any): { any }
	if type(json) ~= "table" then
		return {}
	end
	if type(json.data) == "table" then
		return json.data
	end
	return json
end

-- A server object answer: `{ "data": {...} }` or the object itself.
function M.object(json: any): any
	if type(json) == "table" and type(json.data) == "table" then
		return json.data
	end
	return json
end

return M
