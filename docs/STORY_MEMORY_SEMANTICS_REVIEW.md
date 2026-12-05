# Story Trial memory semantics — review patch

Status: review-only proposal. No runtime code, database schema, or production behavior is changed by this patch.

## Required behavior

For both Story Whisper (SW) and Night Story (NS), every authenticated request must use the stable, server-resolved account `chat_id`.

| Use Memory | Read prior persistent memory | Write this request to persistent memory |
|---|---:|---:|
| ON | Yes, scoped to this account's chat_id | Yes |
| OFF | No | Yes |

Additional rules:

- `fresh_context` must never replace or randomize the stable account `chat_id`.
- Fresh Context is a one-request instruction to generate without loading prior memory. The user request and generated answer are still saved under the stable account `chat_id`.
- Browser-supplied `chat_id` must not override the server-resolved authenticated identity.
- Text and audio requests must have identical memory semantics.
- SW and NS databases remain separate; no cross-agent memory reads.
- Never fall back to a global/all-chat query for a normal API request.

## Findings from current main

### 1. Gateway — `gateway.py`

- Both `/api/chat` and `/api/chat/audio` currently generate a random numeric `chat_id` when `fresh_context=True` for authenticated Story Trial users.
- That breaks continuity: the next request resolves the account's normal `chat_id`, so the fresh-context conversation is stored under a different owner key and is not naturally part of the user's persistent history.
- The gateway request model and forwarding payload do not currently carry an explicit `use_memory` flag.
- Text and audio contain parallel identity-resolution code; both must be corrected together.

Proposed change:
- Keep `_get_story_chat_id(verified_email)` as the sole source of authenticated account identity, whether or not Fresh Context is selected.
- Add `use_memory: bool = True` to text and audio request contracts.
- Forward `use_memory = requested_use_memory AND NOT fresh_context` to the Story agent.
- Do not generate a random `chat_id` for authenticated Fresh Context requests.
- Keep the existing anonymous-session restrictions unchanged unless separately reviewed.

### 2. Story Trial UI

Files:
- `src/pages/StoryTrial.jsx`
- `src/pages/StoryTrialAdvanced.jsx`

Current main has a Fresh Story checkbox in the standard UI, but no explicit Use Memory control is present in the fetched Advanced UI.

Proposed change:
- Add an explicit Use Memory checkbox, default ON, to both standard and advanced modes.
- Send the flag with text and audio submissions.
- Preserve Fresh Story as a separate control; when enabled it suppresses memory reads for that request but does not suppress persistence writes.
- Do not change unrelated layout, translations, or image-generation behavior in this patch.

### 3. Story Whisper — `scripts/lele_api.py`

- `process_message()` currently calls `load_memory_by_suffix("SW", chat_id=chat_id)` unconditionally.
- User and assistant output are already saved with `chat_id=chat_id` in the normal story/audio paths.
- Add `use_memory: bool = True` to the Pydantic request model, `process_message()`, and audio form.
- When false, set the prompt memory string to empty; leave all existing save operations intact.
- Pass the flag through both `/ask` and `/ask/audio`.

### 4. Night Story — `scripts/lele_api.py`

- `process_message()` currently calls `load_memory_by_suffix("NS", limit=2, chat_id=chat_id)` unconditionally.
- Normal story/audio paths already save both user input and generated answer with the supplied `chat_id`.
- Add and forward the same `use_memory` flag as SW.
- When false, skip the read and pass an empty memory string; do not skip writes.
- Keep the existing per-chat SQL filter in `core/memoryPG.py`.

### 5. Data safety and migration

- Do not run migrations as part of this patch.
- Before deployment, verify the `chat_id` column and isolation migration on both `lele_sw` and `lele_ns`.
- Back up both databases before any schema change.
- Existing unassigned/NULL historical rows must remain unassigned.

## Acceptance tests

1. ON + text: response uses only the same user's prior SW/NS memory; both turns are persisted under that user's stable chat_id.
2. OFF + text: response receives no prior memory; user prompt and generated response are still persisted under that same chat_id.
3. ON + audio: same as ON + text.
4. OFF + audio: same as OFF + text.
5. Fresh Context + ON: no prior memory is read for that request; new exchange is still persisted under stable chat_id.
6. Two different accounts: neither can read the other's rows in either agent database.
7. Same account across SW and NS: memories remain isolated by database/agent.
8. Missing/invalid authenticated chat_id: request fails closed; no random ID or shared fallback is created.
9. Legacy anonymous behavior and admin maintenance/export tools remain unchanged.

## Scope / deployment

This review patch intentionally changes documentation only. Once the semantics and tests are approved, implement the gateway, UI, SW, and NS changes in separate feature branches/PRs. Do not merge to `main` or deploy until the acceptance tests and both database checks pass.
