// Pi reports a session reopened from the command line (`pi -c`, `pi -r`,
// `pi --session <file>`, terminal session restore) as session_start "startup";
// only an in-process switch such as /resume reports "resume". Reopening a
// session with history must draw a recap either way.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerApiProvider } from "@earendil-works/pi-ai/compat";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import sessionRecap from "../index.ts";

const agentDir = mkdtempSync(join(tmpdir(), "recap-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

function writeSettings(contents, symlinkLoop = false) {
	const file = join(agentDir, "session-recap.json");
	rmSync(file, { force: true });
	if (symlinkLoop) {
		symlinkSync("session-recap.json", file);
	} else if (contents !== undefined) {
		writeFileSync(file, contents);
	}
}

const API = "recap-startup-test";
let requests = 0;
let lastRequest;

function stubStream(kind) {
	return (model, _context, options) => {
		requests++;
		lastRequest = { kind, model, options };
		return {
			result: async () => ({
				role: "assistant",
				content: [{ type: "text", text: "Fixing the bridge integration. Next: rerun the suite." }],
				stopReason: "stop",
			}),
		};
	};
}

for (const api of [API, "openai-codex-responses"]) {
	registerApiProvider({ api, stream: stubStream("stream"), streamSimple: stubStream("streamSimple") });
}

function makePi() {
	const handlers = new Map();
	const flags = new Map();
	const commands = new Map();
	const saved = [];
	return {
		commands,
		flags,
		saved,
		appendEntry(customType, data) {
			saved.push({ customType, data });
		},
		emit(event, payload, ctx) {
			for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
		},
		on(event, handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerCommand(name, command) {
			commands.set(name, command);
		},
		registerFlag(name, options) {
			// Keep the test from touching the real terminal's focus reporting.
			flags.set(name, name === "recap-disable-focus" ? true : options.default);
		},
		getFlag(name) {
			return flags.get(name);
		},
	};
}

function makeCtx(branch) {
	const widgets = [];
	const ctx = {
		hasUI: true,
		model: {
			id: "recap-startup-model",
			name: "Recap startup model",
			api: API,
			provider: "recap-startup",
			baseUrl: "http://localhost.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 4096,
		},
		modelRegistry: {
			find: () => undefined,
			getAvailable: () => [],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "unused" }),
		},
		sessionManager: {
			getSessionFile: () => undefined,
			getSessionId: () => "test-session",
			buildSessionProjection: () => ({
				entries: branch.map((sourceEntry) => ({
					sourceEntry,
					messages: sourceEntry.type === "message" ? [sourceEntry.message] : [],
				})),
			}),
			getBranch: () => branch,
		},
		ui: {
			setStatus() {},
			notify() {},
			setWidget(_key, content) {
				if (typeof content === "function") {
					content({ mode: "regular", children: [] }, this.theme);
					return;
				}
				if (content !== undefined) widgets.push(content);
			},
			theme: { fg: (_n, t) => t, bold: (t) => t },
		},
	};
	return { ctx, widgets };
}

const history = [
	{ type: "message", id: "request", message: { role: "user", content: "Please fix the bridge integration." } },
	{
		type: "message",
		id: "reply",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "bridge.ts" } }],
		},
	},
];

const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

const fixedSettings = '{"model":{"provider":"fixed","model":"fixed-model"}}';

test("session-recap.json sets the recap model", async (t) => {
	t.after(() => writeSettings(undefined));
	const pi = makePi();
	sessionRecap(pi);
	const { ctx } = makeCtx(history);
	const fixed = { ...ctx.model, provider: "fixed", id: "fixed-model" };
	const flagModel = { ...ctx.model, provider: "flag", id: "flag-model" };
	const router = { ...ctx.model, provider: "router", id: "openai/gpt-x" };
	const slashProvider = { ...ctx.model, provider: "router/openai", id: "gpt-x" };
	const models = [fixed, flagModel, router, slashProvider];
	const rows = [
		{ name: "file model", file: fixedSettings, expected: fixed },
		{ name: "file removed", fileBefore: fixedSettings, expected: ctx.model },
		{ name: "automatic recap disabled", file: fixedSettings, disabled: true, expected: fixed },
		{ name: "flag wins", file: fixedSettings, flag: "flag/flag-model", expected: flagModel },
		{
			name: "model id with a slash",
			file: '{"model":{"provider":"router","model":"openai/gpt-x"}}',
			expected: router,
		},
		{
			name: "provider with a slash",
			file: '{"model":{"provider":"router/openai","model":"gpt-x"}}',
			expected: slashProvider,
		},
		{ name: "model not in the registry", file: fixedSettings, unregistered: true, expected: ctx.model },
	];

	for (const row of rows) {
		pi.flags.set("recap-model", row.flag ?? "");
		pi.flags.set("recap-disable", row.disabled ?? false);
		ctx.modelRegistry.find = (provider, id) => {
			if (row.unregistered) return undefined;
			return models.find((model) => model.provider === provider && model.id === id);
		};
		if (row.fileBefore !== undefined) {
			writeSettings(row.fileBefore);
			pi.emit("session_start", { type: "session_start", reason: "new" }, ctx);
		}
		writeSettings(row.file);
		lastRequest = undefined;
		pi.saved.length = 0;

		pi.emit("session_start", { type: "session_start", reason: "new" }, ctx);
		await pi.commands.get("recap").handler("", ctx);

		assert.deepEqual(lastRequest?.model, row.expected, `${row.name}: request model`);
		assert.equal(pi.saved.at(-1)?.data.model, `${row.expected.provider}/${row.expected.id}`, `${row.name}: saved model`);
	}
});

test("invalid session-recap.json settings are ignored with one warning", async (t) => {
	t.after(() => writeSettings(undefined));
	const pi = makePi();
	sessionRecap(pi);
	const { ctx } = makeCtx(history);
	ctx.model.reasoning = true;
	const fixed = { ...ctx.model, provider: "fixed", id: "fixed-model" };
	const late = { ...fixed, id: "late-model" };
	let lateKnown = false;
	ctx.modelRegistry.find = (provider, id) => {
		if (provider === fixed.provider && id === fixed.id) return fixed;
		if (lateKnown && provider === late.provider && id === late.id) return late;
		return undefined;
	};
	const unknownSettings = '{"model":{"provider":"fixed","model":"unknown-model"}}';
	const notifications = [];
	ctx.ui.notify = (message, type) => notifications.push({ message, type });
	const rows = [
		{ name: "invalid JSON", file: "{", warnings: 1, expected: ctx.model },
		{ name: "not an object", file: "[]", warnings: 1, expected: ctx.model },
		{ name: "`model` is a string", file: '{"model":"fixed/fixed-model"}', warnings: 1, expected: ctx.model },
		{
			name: "`model` without `model`",
			file: '{"model":{"provider":"fixed"}}',
			warnings: 1,
			message: "session-recap: session-recap.json: model must have non-empty provider and model strings",
			expected: ctx.model,
		},
		{
			name: "empty provider",
			file: '{"model":{"provider":"","model":"fixed-model"}}',
			warnings: 1,
			message: "session-recap: session-recap.json: model must have non-empty provider and model strings",
			expected: ctx.model,
		},
		{ name: "symlink loop", symlinkLoop: true, warnings: 1, expected: ctx.model },
		{
			name: "other key",
			file: '{"model":{"provider":"fixed","model":"fixed-model"},"awaySeconds":60}',
			warnings: 0,
			expected: fixed,
		},
		{ name: "no file", warnings: 0, expected: ctx.model },
		{ name: "no UI", file: "{", warnings: 0, hasUI: false },
		{
			name: "level outside the list",
			file: '{"thinking":"xhigh"}',
			warnings: 1,
			expected: ctx.model,
			maxTokens: 256,
		},
		{ name: "inherited key", file: '{"thinking":"toString"}', warnings: 1, expected: ctx.model },
		{ name: "two problems", file: '{"model":"bad","thinking":["low"]}', warnings: 1, expected: ctx.model },
		{
			name: "one problem, one valid value",
			file: '{"model":"bad","thinking":"low"}',
			warnings: 1,
			expected: ctx.model,
			reasoning: "low",
		},
		{
			name: "known file model, invalid thinking",
			file: '{"model":{"provider":"fixed","model":"fixed-model"},"thinking":"bad"}',
			warnings: 1,
			message: "session-recap: session-recap.json: thinking must be one of: minimal, low, medium, high",
			expected: fixed,
		},
		{
			name: "unknown file model",
			file: unknownSettings,
			warnings: 1,
			message: "session-recap: session-recap.json: model fixed/unknown-model is not known to Pi",
			expected: ctx.model,
		},
		{
			name: "unknown file model and a second problem",
			file: '{"model":{"provider":"fixed","model":"unknown-model"},"thinking":"bad"}',
			warnings: 1,
			message: "session-recap: session-recap.json: model fixed/unknown-model is not known to Pi; thinking must be one of: minimal, low, medium, high",
			expected: ctx.model,
		},
		{ name: "unknown file model, no UI", file: unknownSettings, warnings: 0, hasUI: false },
		{
			name: "unknown file model, flag set",
			file: unknownSettings,
			flag: "fixed/fixed-model",
			warnings: 1,
			message: "session-recap: session-recap.json: model fixed/unknown-model is not known to Pi",
			expected: fixed,
		},
		{
			name: "file model known after the session start",
			file: '{"model":{"provider":"fixed","model":"late-model"}}',
			warnings: 1,
			expected: late,
		},
	];

	for (const row of rows) {
		writeSettings(row.file, row.symlinkLoop);
		pi.flags.set("recap-model", row.flag ?? "");
		ctx.hasUI = row.hasUI ?? true;
		lastRequest = undefined;
		notifications.length = 0;

		lateKnown = false;
		assert.doesNotThrow(() => pi.emit("session_start", { type: "session_start", reason: "new" }, ctx), row.name);
		assert.equal(notifications.length, row.warnings, `${row.name}: warning count at session start`);
		lateKnown = true;
		await pi.commands.get("recap").handler("", ctx);

		assert.equal(notifications.length, row.warnings, `${row.name}: warning count after /recap`);
		for (const { message, type } of notifications) {
			assert.equal(type, "warning", `${row.name}: warning type`);
			assert.match(message, /session-recap\.json/, `${row.name}: warning message`);
			if (row.message !== undefined) assert.equal(message, row.message, `${row.name}: warning message`);
		}
		assert.deepEqual(lastRequest?.model, row.expected, `${row.name}: request model`);
		assert.equal(lastRequest?.options.reasoning, row.reasoning, `${row.name}: reasoning`);
		if (row.maxTokens !== undefined) {
			assert.equal(lastRequest?.options.maxTokens, row.maxTokens, `${row.name}: maxTokens`);
		}
	}
});

test("the thinking setting turns reasoning on and raises the token cap", async (t) => {
	t.after(() => writeSettings(undefined));
	const pi = makePi();
	sessionRecap(pi);
	const { ctx } = makeCtx(history);
	const fixed = { ...ctx.model, provider: "fixed", id: "fixed-model", reasoning: true, maxTokens: 4096 };
	const rows = [
		{ name: "minimal", thinking: "minimal", expectedReasoning: "minimal", expectedMaxTokens: 1280 },
		{ name: "low", thinking: "low", expectedReasoning: "low", expectedMaxTokens: 2304 },
		{ name: "medium", thinking: "medium", expectedReasoning: "medium", expectedMaxTokens: 8448 },
		{ name: "high", thinking: "high", expectedReasoning: "high", expectedMaxTokens: 16640 },
		{
			name: "cap at the model limit",
			thinking: "high",
			fileModel: fixed,
			reasoning: false,
			expectedReasoning: "high",
			expectedMaxTokens: 4096,
		},
		{ name: "model without reasoning", thinking: "low", reasoning: false, expectedMaxTokens: 256 },
		{
			name: "Codex with thinking",
			thinking: "low",
			api: "openai-codex-responses",
			expectedReasoning: "low",
			expectedMaxTokens: 2304,
		},
	];

	for (const row of rows) {
		const fileModel = row.fileModel;
		writeSettings(JSON.stringify({
			model: fileModel ? { provider: fileModel.provider, model: fileModel.id } : undefined,
			thinking: row.thinking,
		}));
		ctx.modelRegistry.find = (provider, id) => {
			if (fileModel && provider === fileModel.provider && id === fileModel.id) return fileModel;
			return undefined;
		};
		ctx.model.api = row.api ?? API;
		ctx.model.reasoning = row.reasoning ?? true;
		ctx.model.maxTokens = 64_000;
		lastRequest = undefined;

		pi.emit("session_start", { type: "session_start", reason: "new" }, ctx);
		await pi.commands.get("recap").handler("", ctx);

		if (fileModel) assert.deepEqual(lastRequest?.model, fileModel, `${row.name}: request model`);
		assert.equal(lastRequest?.kind, "streamSimple", `${row.name}: request kind`);
		assert.equal(lastRequest.options.reasoning, row.expectedReasoning, `${row.name}: reasoning`);
		assert.equal(lastRequest.options.maxTokens, row.expectedMaxTokens, `${row.name}: maxTokens`);
		assert.equal(lastRequest.options.reasoningEffort, undefined, `${row.name}: reasoningEffort`);
	}
});

test("reopening a session from the command line draws a recap", async () => {
	requests = 0;
	const pi = makePi();
	sessionRecap(pi);
	const { ctx, widgets } = makeCtx(history);

	pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
	await settle();

	assert.equal(requests, 1);
	assert.deepEqual(widgets, [["✦ recap", "Fixing the bridge integration. Next: rerun the suite."]]);
	assert.deepEqual(pi.saved, [
		{
			customType: "session-recap",
			data: {
				text: "Fixing the bridge integration. Next: rerun the suite.",
				model: "recap-startup/recap-startup-model",
			},
		},
	]);
	pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
});

test("starting a fresh session draws no recap", async () => {
	requests = 0;
	const pi = makePi();
	sessionRecap(pi);
	const { ctx, widgets } = makeCtx([]);

	pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
	await settle();

	assert.equal(requests, 0);
	assert.deepEqual(widgets, []);
	pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
});

test("reopening with an initial prompt draws no recap", async () => {
	requests = 0;
	const pi = makePi();
	sessionRecap(pi);
	const { ctx, widgets } = makeCtx(history);

	// `pi -c "<prompt>"`: the agent starts before the recap timer fires.
	pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
	pi.emit("agent_start", { type: "agent_start" }, ctx);
	await settle();

	assert.equal(requests, 0);
	assert.deepEqual(widgets, []);
	pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
});

test("saving a recap persists its data without changing which session -c reopens", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "recap-timestamps-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const older = SessionManager.create(dir, dir);
	const newer = SessionManager.create(dir, dir);
	for (const manager of [older, newer]) {
		for (const entry of history) manager.appendMessage(entry.message);
	}
	const file = older.getSessionFile();
	utimesSync(file, 1_700_000_000.123456, 1_700_000_100.654321);
	utimesSync(newer.getSessionFile(), 1_700_000_200, 1_700_000_200);
	const before = statSync(file);
	const pi = makePi();
	pi.appendEntry = (customType, data) => older.appendCustomEntry(customType, data);
	sessionRecap(pi);
	const { ctx, widgets } = makeCtx(history);
	ctx.sessionManager = older;

	await pi.commands.get("recap").handler("", ctx);

	const after = statSync(file);
	assert.ok(Math.abs(after.atimeMs - before.atimeMs) < 0.001, "atime must be preserved to filesystem precision");
	assert.ok(Math.abs(after.mtimeMs - before.mtimeMs) < 0.001, "mtime must be preserved to filesystem precision");
	const saved = SessionManager.open(file).getBranch().at(-1);
	assert.equal(saved.type, "custom");
	assert.equal(saved.customType, "session-recap");
	assert.deepEqual(saved.data, { text: widgets[0][1], model: "recap-startup/recap-startup-model" });
	assert.equal(SessionManager.continueRecent(dir, dir).getSessionFile(), newer.getSessionFile());
});

const savedRecap = (text) => ({
	type: "custom",
	customType: "session-recap",
	data: { text, model: "recap-startup/recap-startup-model" },
});

test("a recap drawn while the agent runs is shown but not saved", async () => {
	const pi = makePi();
	sessionRecap(pi);
	const { ctx, widgets } = makeCtx(history);

	pi.emit("agent_start", { type: "agent_start" }, ctx);
	await pi.commands.get("recap").handler("", ctx);

	assert.equal(widgets.length, 1);
	assert.deepEqual(pi.saved, []);
	pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
});

for (const reason of ["startup", "resume", "fork"]) {
	test(`${reason} shows the latest current recap without a model call`, async () => {
		requests = 0;
		const pi = makePi();
		sessionRecap(pi);
		const { ctx, widgets } = makeCtx([
			...history,
			savedRecap("Older recap."),
			savedRecap("Saved recap."),
			{ type: "model_change", provider: "recap-startup", modelId: "recap-startup-model" },
			{ type: "thinking_level_change", thinkingLevel: "high" },
			{ type: "label", targetId: "request", label: "Bookmark" },
			{ type: "session_info", name: "Bridge" },
			{ type: "custom", customType: "other-extension", data: {} },
		]);

		pi.emit("session_start", { type: "session_start", reason }, ctx);
		await settle();

		assert.equal(requests, 0);
		assert.deepEqual(widgets, [["✦ recap", "Saved recap."]]);
		assert.deepEqual(pi.saved, [], "a reused recap must not be saved again");
		pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
	});
}

for (const after of [
	history[1],
	{ type: "custom_message", customType: "note", content: "Note." },
	{ type: "compaction", summary: "Summary.", firstKeptEntryId: "request", tokensBefore: 100 },
	{ type: "branch_summary", summary: "Summary.", fromId: "reply" },
	{ type: "context_edit", targetId: "request", replacement: { content: "Updated task." } },
]) {
	test(`reopening drafts a new recap after ${after.type}`, async () => {
		requests = 0;
		const pi = makePi();
		sessionRecap(pi);
		const { ctx, widgets } = makeCtx([
			...history,
			savedRecap("Stale recap."),
			after,
		]);

		pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		await settle();

		assert.equal(requests, 1);
		assert.deepEqual(widgets, [["✦ recap", "Fixing the bridge integration. Next: rerun the suite."]]);
		assert.equal(pi.saved.length, 1);
		pi.emit("session_shutdown", { type: "session_shutdown" }, ctx);
	});
}
