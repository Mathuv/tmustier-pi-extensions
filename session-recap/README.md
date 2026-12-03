# session-recap

"While you were away" recap for Pi, modelled on Claude Code's away-summary. When you've genuinely been away from a Pi session, a short recap is drafted while you're gone and parked at the end of the scrollable transcript so it's waiting when you return. In Pi's regular TUI it stays above the editor.

![session-recap widget in a live Pi session](./assets/recap.png)

Built for multi-clauding / multi-pi workflows where several agent sessions run in parallel tabs.

The recap orients rather than reports: it states the high-level task first (what you're building or debugging), then the concrete next step — the last assistant message is already on screen; what you've lost after a context switch is the task thread.

## How it triggers

1. **Away timer.** The extension enables terminal focus reporting (DECSET `?1004`) on session start. After the terminal has been continuously blurred for `--recap-away-seconds` (default 90s), a recap is generated and shown, so it's parked above the editor when you refocus.
2. **Turn ends while you're away.** If the agent finishes a turn while the terminal is blurred — the prime multi-tab moment — a recap is drafted after a short debounce.
3. **Idle fallback.** Only on terminals that haven't demonstrated focus-reporting support: `--recap-idle-seconds` (default 120s) after the last `turn_end` with no input, a recap is generated anyway. The first real focus event disarms this path for the session.

Also fires automatically when you reopen a session with history, so you know where it left off: `/resume`, `/fork`, `pi -c`, `pi -r`, `pi --session <file>`, or a terminal restoring its sessions. It is skipped when you reopen with a prompt (`pi -c "<prompt>"`), because the agent starts work straight away.

The recap disappears when you submit a message or new agent work begins. It is never sent to the model.

## Saved recaps

Each recap is saved in the session as a `session-recap` custom entry with the recap text and the `provider/id` of the model that drafted it:

```json
{ "type": "custom", "customType": "session-recap", "data": { "text": "…", "model": "openai-codex/gpt-5.6-luna" } }
```

When you reopen a session, a saved recap that is still current is shown at once, with no model call. It stays current until a message, compaction, branch summary or context edit lands after it; model changes, labels and other metadata do not count. Otherwise a new recap is drafted and saved. This makes restoring many terminal tabs free when nothing has changed, and gives other tools a recent summary of each session to read.

Saved recaps do not appear in the transcript, are hidden in `/tree` by default, and do not change a session's position in the session picker. A recap drawn while the agent is running (`--recap-during-active`) is shown but not saved.

Saving a recap preserves the session file's access and modification times, so it does not change which session `pi -c` reopens.

Quick alt-tabs cost nothing: no model call is made until you've actually been away for the full threshold. If you return while a recap is still drafting, it's allowed to finish — it lands moments after you're back, which is exactly when it helps.

## Terminal compatibility

| Terminal | Focus reporting | Notes |
|---|---|---|
| iTerm2, Ghostty, Alacritty, Kitty, WezTerm, xterm | ✅ | Works out of the box. |
| VS Code integrated terminal, Warp | ✅ | Works. |
| Apple Terminal | ⚠️ Partial | Idle fallback covers it. |
| tmux | ✅ (with config) | Add `set -g focus-events on` to `~/.tmux.conf`, then `tmux source-file ~/.tmux.conf`. |

If focus events cause any weirdness in your terminal, run with `--recap-disable-focus` and the idle fallback still works.

## Model

The extension selects the recap model in this order:

1. `--recap-model` when set.
2. `model` in `session-recap.json` when set.
3. `anthropic/claude-haiku-5-5` for Anthropic sessions.
4. GPT-6 Luna when the active model is GPT and its provider offers Luna.
5. The currently active model otherwise.

The recap sends no system prompt, no tools and no Agent Skills, and never writes to the prompt cache. Pi saves its system prompt and tools in the session as `system` messages; the recap leaves those out and sends only the conversation. Reasoning is off unless you set `thinking`. When reasoning is off, the extension sends Codex models `reasoningEffort: "none"` to prevent use of the server-side default.

It uses a 30-message window from Pi's current projected context, plus the earliest non-omitted user request on the active branch and the latest active compaction or branch summary. Context edits to that request are honoured, including replacement and omission. Large initial requests and tool results retain their beginning and end.

Custom providers work when they use a built-in pi-ai API type. Pi-only custom handlers are skipped because the standalone compatibility layer cannot route them; use `--recap-model "<provider>/<id>"` to select a supported model. A recap on a `claude-bridge` model fails because pi-claude-bridge 0.13.2 accepts only one text message in a direct request. Set `model` to a model from a different provider.

## Install

### Pi package manager

```bash
pi install git:github.com/Mathuv/tmustier-pi-extensions
```

Filter to just this extension in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/Mathuv/tmustier-pi-extensions",
      "extensions": ["session-recap/index.ts"],
      "skills": []
    }
  ]
}
```

If you also load `git:github.com/tmustier/pi-extensions`, add `"-session-recap/index.ts"` to the `extensions` list of that entry. If that entry has no `extensions` list, give it one with only this item.

### Local clone

```json
{
  "extensions": [
    "~/pi-extensions/session-recap/index.ts"
  ]
}
```

## Flags

| Flag | Default | Description |
|---|---|---|
| `--recap-away-seconds <n>` | `90` | Seconds of continuous terminal blur before an away recap is generated. |
| `--recap-idle-seconds <n>` | `120` | Idle-fallback delay after `turn_end`, used only when the terminal doesn't report focus. |
| `--recap-disable-focus` | `false` | Disable DECSET `?1004` focus reporting. Idle fallback still runs. |
| `--recap-during-active` | `false` | Allow away recaps while an agent turn is still running, instead of deferring to the end of the turn. |
| `--recap-disable` | `false` | Disable the automatic recap entirely. `/recap` still works. |
| `--recap-model "<p/id>"` | automatic | Override model selection, e.g. `anthropic/claude-sonnet-4-6`. |

## Settings

Use `~/.pi/agent/session-recap.json`. If you set `PI_CODING_AGENT_DIR`, use `session-recap.json` in that directory instead.

```json
{
  "model": { "provider": "openai-codex", "model": "gpt-6-luna" }
}
```

| Key | Description |
|---|---|
| `model` | Fixed recap model. Set `provider` to the provider name and `model` to the model ID. |
| `thinking` | Recap reasoning level: `minimal`, `low`, `medium`, or `high`. The default is off. The setting has no effect on models without reasoning support. With reasoning on, the extension asks pi-ai for at most 256 plus 1024, 2048, 8192, or 16384 output tokens, respectively. The request does not exceed the model's output limit. For Claude models without adaptive thinking, pi-ai adds the thinking budget again on the `anthropic-messages` and `bedrock-converse-stream` APIs. |

The extension reads the file at each session start. Run `/reload` to apply an edit. The extension ignores invalid values and shows one warning. It ignores other keys without a warning.

If Pi does not know the model at session start, the warning names the model. Without `--recap-model`, the session model then drafts the recap. The extension makes this check also when `--recap-model` is set. If a provider adds the model later, the extension uses the model from then on.

The extension does not read a per-project file because the recap model receives the transcript.

## Command

| Command | Description |
|---|---|
| `/recap` | Force-generate a recap right now, bypassing the activity gate. |

## License

MIT
