---
name: metri-eval-import
description: Convert Inspect .eval logs with recorded Responses API calls into editable normal Metri traces, verify fidelity, and serve them with model swapping. Use for .eval-to-Metri import or replay setup; not to run an evaluation or convert a final transcript into invented API calls.
---

Use the shared `metri-eval` command. It imports actual native request/response pairs and uses the ordinary Metri server. It makes no provider call during inspect, convert, verify, or server startup. Do not write another one-off converter or substitute forum posts for model calls.

If the command is not on PATH, run the [bundled entrypoint](scripts/metri_eval.py) with Python. It resolves the repository from its own location, so it works from another working directory. Requires Python3 and the repository's `metri/requirements.txt` (PyYAML).

```sh
metri-eval inspect /absolute/path/run.eval
metri-eval convert /absolute/path/run.eval /absolute/path/another.eval --out /absolute/path/new-bundle
metri-eval verify /absolute/path/new-bundle
metri-eval serve /absolute/path/new-bundle --port 8806 --background
```

Inspect first. Use `--sample ID_OR_UUID`, `--epoch N`, `--role target` (or `unspecified`) and `--model EXACT_NAME` to select the intended model calls. Inspect reports sample IDs, roles, models, failed attempts, unsupported calls and history splits. A multi-agent log is not automatically one linear conversation. Each sample/epoch and independent or reset history becomes a separate trace with its complete recorded input. A source session that discards reasoning or rewrites previous messages can therefore split into several editable traces. Do not merge these by manufacturing missing history. All selected supported calls are retained in source order.

The native provider must be identified as `openai` or `openrouter`; the bundle registers its original model/provider for correct regeneration. The current supported format is a complete recorded Responses request with `input` array and response with `output` array, stored in ZIP `.eval` sample JSON or legacy JSON logs. Missing attachments, hidden conversation chains, reference-compressed calls, Chat Completions and other provider formats are reported explicitly. These are not silently converted from Inspect's final `messages`. By default an unsupported selected call, incomplete evaluation, or failed sample prevents conversion. `--allow-partial` is for an explicitly partial artifact; it labels the resulting traces PARTIAL and lists every omission. Failed model attempts remain in the unchanged copied source and manifest, not fake gray responses.

Conversion preserves original source files and full model-visible content. Disclosed transport amendments: expand native attachments; omit SDK headers from body JSON; flatten nonconflicting SDK extra_body; restore access_programs from the recorded served response; disable server-side storage for editable replay. Existing directories are never overwritten. Original roles, tools, call IDs, arguments, results and response JSON remain intact. No native role-to-instructions rewrite or inferred reasoning.

The bundle has `sources/`, immutable-at-import `baseline/`, editable `data/`, `manifest.json`, and `VERIFICATION.json`. Verify compares each imported call with the native source, not only a total count. After human edits, ordinary verify reports `runtime_modified` (exit2); `verify --baseline-only` checks the original import without undoing edits. Keep the original bundle and source evidence. Native logs may contain private content; do not publish them merely to share a viewer.

Serve overrides all normal Metri data paths and uses isolated model settings. Auto-approve and Auto-generate start off. The normal model picker, pencil, versions and rewind remain available. An earlier swap preserves later historical outputs; use rewind to make a new continuation. Metri does not run the original source environment: future tool replies are authored simulation unless separately measured. Read the existing Metri skill when drafting or continuing, and obey the current user authorization.

Before offering swaps as ready, check credential presence and `/api/swap-models`; UI tests alone do not prove provider acceptance. OpenAI uses the ordinary server's environment/local Codex auth. For a configured OpenRouter credential file, pass `serve --openrouter-env PATH`; only OPENROUTER_KEY or OPENROUTER_API_KEY assignments are parsed, never executed or copied. This machine's authorized source is documented in `metri/data/AGENT_SETUP.local.md`. Never print keys. Model calls still require the user's normal approval; imports do not authorize a test call.

OpenRouter has stricter replay-envelope rules than native OpenAI records. The server's outbound provider adapter supplies stable replay IDs for assistant messages with null/missing IDs and omits null tool_choice. It logs the exact outbound body and adjustments without changing the historical trace. Standard cross-model swapping removes provider-specific reasoning replay. Preserve those distinctions in any fidelity claim.

Inspect the actual browser: switch traces, open the model picker, open/discard an edit, and confirm prompt/tool visibility and useful bookmarks. Use the standard rail UI for human-meaningful labels supported by the trace; the importer only adds first/last navigation points. Report the URL, selected traces, exact conversion changes and any unsupported content or provider checks not performed.
