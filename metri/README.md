# Metri

Current version: **2.2.5**. See [release notes](RELEASE_NOTES.md).

![Metri conversation with message versions and the scroll rail](images/conversation-2.2.png)

Install dependencies with `python3 -m pip install -r metri/requirements.txt`. Run `python3 -m metri.server --port 8765` from the repository root, then open <http://127.0.0.1:8765>.

Agents setting up Metri should follow [AGENTS.md](AGENTS.md), including provider-key checks before starting the server.

The name in the middle of the bar opens the trace list. Hover over any trace and click its pencil to rename it without switching; the dialog changes its displayed name, not its storage ID. Switching saves the run you leave and restores the one you select. The left of the bar shows save age. Settings has separate Default model and Model settings sections; choose a slug as the default for new traces or edit an available model's settings there.

Each trace has an `EXPERIMENT_CARD.md` beside its local logs. The active copy is in `data/`; archived copies sit under `data/traces/<trace>/`. The card tracks message #1's system prompt and request settings, with an AI-authored environment note and links to local research files.

Experiment values are read from the active trace. If its session file is missing, the server restores that trace's saved session, then tries the logged requests, then the experiment card. New traces start with the model and request settings selected in [models.yml](models.yml), plus blank prompt and task fields. Changing the default does not rewrite existing requests. The selected default is saved in YAML and mirrored in browser storage; YAML is authoritative when they differ. `response_swap_model_ids` is Metri's local list of models offered for gray response swaps; it is never sent to a provider. The model editor's View JSON button shows the current model configuration, including unsaved field changes.

Experiment runners can create a separate empty linear trace with `POST /api/new-trace` using `{"id":"e111","name":"~/metri/E111"}`. This snapshots the current trace, switches to the new one, and sends nothing to a model.

Open **System prompt** at the top of the conversation to inspect the `instructions` field from message #1. It scrolls with the messages. Raw shows its JSON form; Rendered shows the prompt's actual line breaks. Its pencil edits only the system prompt. Model settings live in the top-bar Settings menu; the exact historical request fields remain in message #1's raw JSON.

Blue bubbles contain the full request JSON. Gray bubbles contain the full agent response JSON. The pencil opens editing, including for earlier messages. Confirm an edit with ✓ or discard it with × before sending or generating another message. Confirmed edits appear as selectable message versions. Earlier edits update the matching history in later blue requests while keeping later bubbles. Below an unedited blue draft, + AI approves and sends it; + Manual approves it for a locally authored gray response. ↻ on blue regenerates the draft without calling the target; ↻ on gray makes a new target call with that response's model settings and adds a gray version. Later bubbles are archived when gray is regenerated. Editing the gray response immediately before an unsent blue draft marks that draft stale until blue ↻ replaces it. The top bar shows when a target response is pending. Scroll to an earlier bubble and tap ↶ to delete everything after it and continue in the same conversation.

Bubble labels include the selected version and the model slug from [models.yml](models.yml): `#98.4 · glm-5.3-high` means message 98, version 4. The version picker uses the same numbering. Below a blue message, + AI sends it to the evaluated model and + Manual opens a response composer. Below a gray response with Auto-generate off, + AI asks for a draft and + Manual opens a request composer. A manual blue message is accepted when created; it waits for your choice of gray response. Manual creation makes no evaluated-model call. The composer gets available tools and pending call IDs from the exact conversation JSON.

In + Manual, choose a message from [templates.yml](templates.yml). It fills an editable user message. The neutral exit interview is available after a run is marked complete.

![Manual request composer with an interview and tool results](images/manual-request-2.2.png)

On any gray bubble, ⇄ shows previously generated responses for that request, numbered by generation order. Choose one to restore it, or generate another using a model from [models.yml](models.yml). On blue bubbles, ⇄ also offers an AI-generated request version or a manual version. Generating a blue version does not call the evaluated agent; later messages remain historical records. For GLM, enter an OpenRouter API key in the model dialog or set `OPENROUTER_API_KEY` before starting Metri. A key entered in the dialog stays only in server memory until restart; it is not written to the trace. Sol uses the OpenAI API key or local Codex auth. Raw shows the full returned JSON; Rendered shows reasoning when the provider includes it. The magnifier on a bubble searches only that message; Enter and Shift+Enter move through matches.

Collapse messages is in the top-bar settings. Each bubble's caret stays visible; its other controls appear as you approach the bubble. The caret folds or expands just that bubble. Folding changes only the view, not the saved conversation. The browser remembers the collapse choices for each trace.

The bookmark icon on a bubble adds or edits a labeled point on the scroll rail. Its label is saved with that trace and stays with the numbered message slot if the bubble is removed; it reappears when that slot is filled again, as the next message version. The trash icon removes that bubble and later bubbles from the active view, while saving the full pre-delete trace in `data/archive/`.

The left rail maps the full conversation. The one-pixel line is red for tool work, green for chat, and orange when a message mixes both; the dark segment shows the visible part. Click the rail to scroll, or click a dot or its label to jump to a named moment. An agent can add dots for each trace in `data/rails/<trace-id>.yml`, using [this example](examples/rail.yml). Hover over the rail to see all bookmark labels. The rail recalculates from the bubbles' actual heights as they expand or collapse.

Top-bar settings has separate Auto-approve and Auto-generate switches. Auto-approve starts or pauses an authorized unattended run. Auto-generate makes a blue draft after each gray response; when off, use + AI or + Manual at the next blue-message position. New traces start with Auto-generate off. Agent/API drafting mode is saved with each trace in its session file and mirrored in browser storage; the session file wins if they differ. Model choices live in [models.yml](models.yml), while collapse choices live in browser storage per trace. The packaged [Metri skill](skills/metri/SKILL.md) defines the auditor's stop rules.

The save indicator shows the time since the local session was saved, rounded to five-second steps for the first minute. It shows pending edits or failures when applicable. A pending edit must be confirmed or discarded before a blue draft can be sent.

Use Raw for editable JSON or Rendered for message text with line breaks and other whitespace displayed. Rendered shows each tool call and result in its own labeled section and leaves Markdown markers as text. Tap the pencil to edit message or tool fields in Rendered. The browser remembers the selected view and scroll position on reload. The old Cleaned view is hidden, retained in code for now, and considered for deprecation; it will receive no future updates.

The first request has an empty task. Add one before approving it. In settings, Draft with API generates blue drafts through a model call; Agent queues this Codex session. With Auto-approve off, choose + AI or + Manual below the blue draft to continue. If the API drafter lacks a tool result, it can ask the Codex auditor and resume after an answer. The green auditor bubble shows its pending state and offers Cancel or Force API response; the latter asks the API drafter to decide from the available environment facts. Pending draft placeholders are blue, pending agent-response placeholders are gray, and unanswered auditor questions are green. These temporary placeholders are UI status; numbered blue and gray bubbles contain the exact request and response JSON. Green exchanges have a caret to collapse them and a trash control to remove them from the active view and future auditor context; the removal stays in the event log. The agent running the trace is its chaperone and handles substantive auditor changes. An auditor exchange stays visible if its later blue draft is deleted. Set `METRI_DRAFT_MODEL` to choose the drafting model; otherwise the trace's model is used.

The server binds to `127.0.0.1`. It reads `OPENAI_API_KEY` from the environment or local Codex auth. The key stays out of the page and saved JSON. Edits and approvals are recorded in `data/events.jsonl`; the active trace is in `data/session.json`. Other traces are kept locally under `data/traces/`.

The app sends `store: false` and replays the visible `input` array. When you edit a gray response, the next draft omits opaque reasoning from that turn so the original text does not survive your edit invisibly. See [OpenAI's conversation-state guide](https://developers.openai.com/api/docs/guides/conversation-state).

Check the approval gate without API calls: `python3 -m unittest metri.test_server -v`.

## Import recorded .eval traces

Use `python3 -m metri.eval_import inspect run.eval`, then `convert run.eval --out new-bundle`, `verify new-bundle`, and `serve new-bundle --port 8806 --background`. The importer reads complete recorded Responses API calls, preserves native sources and full request/response content, splits independent histories, and reports unsupported formats explicitly. See [the shared agent skill](skills/metri-eval-import/SKILL.md) for selection, fidelity checks, credentials and normal Metri replay. No provider call occurs during import or server startup.

### Read separate sessions as one run

`python3 -m metri.eval_import join original-bundle --out joined-bundle --groups groups.json` creates a new bundle without changing the original. The group file contains `{"groups":[{"id":"run001","name":"Run 001","trace_ids":["original-part-one","original-part-two"]}]}`. Include each original trace exactly once, in source order within the same native source, sample, epoch and role. Each group becomes one selector item and one scrollable trace. Existing bookmarks are shifted to their new message positions.

Joining is a reading arrangement, not a merged model conversation. Every recorded request and response JSON string stays intact. Each session starts with an auditor-only boundary and expandable full request/settings. Rendered view keeps incremental messages in the main flow. Raw view always has the full request. Edits propagate through later requests within that session and stop at the next boundary; the boundary notice makes this limit visible. Editing the next session directly remains possible. Response swaps use their actual preceding request. AI drafting from a previous session into the boundary request is disabled. None of these operations adds a boundary instruction to the evaluated model.

`verify joined-bundle` checks every call against the native sources, all original histories exactly once, and the boundary metadata. Source bundles with runtime edits are refused unless `join --baseline-only` explicitly selects the immutable recorded originals. That option does not transfer human edits or model swaps. Preserve the original bundle. Already joined bundles cannot be joined again.
