# Changelog

## 0.1.52 (unreleased)

- When a verified saved chat has no visible Delete control, keep it and prepare the next image chat. Uncertain delete delivery or an unsafe composer still stops the batch.

## 0.1.51 (unreleased)

- Extension Batch Console UI in `popup.html` / `popup.js` (and full-tab mode via `?tab=1`) showing live batch progress (`saved / total / untouched`), stop reason, **Pause**, and **Resume Remaining** (clears non-safety batch halt and queues only untouched items, never re-sending failed/halted prompts).

## 0.1.50 (unreleased)

- `unchangedResult()` accepts `<= 1` `ChatGPT said:` headings for saved-chat deletion when prompt binding and gallery images match; result poll lowered to `750 ms` and delete-confirmation recheck to `500 ms`.
- Batch feeder auto-prepares `Create image` on fresh idle plain chats (`tab_idle: true`).

## 0.1.49 (unreleased)

- Faster generated-image detection: `galleryImagesAfterUserHeading()` uses the shared gallery selector, removes the `ChatGPT said:` heading gate when a `You said:` turn exists, and falls back to `document` when `conversation()` is hidden.
- Faster stall recovery and polling: `content.js` polls every 1 s and triggers `image-stall` 10 s after `busy()` clears (45 s unseen-busy, 75 s fallback, down from 150 s).
- Zero inter-job dead time: `worker.js` polls immediately (`300 ms`) after a clean `image-result`, `claim()` synchronously runs `BatchFeeder.tick_running()` when the paired tab is ready, and `heartbeat()`/`cleanup()` wake the batch feeder.

## 0.1.48 (unreleased)

- Batch stops immediately only on safety tab errors (`verification`, `restriction`, `rate_limit`, `access`); transient non-safety errors wait for the in-flight job outcome (up to `generation_timeout_seconds + 120` s) or 90 s between jobs, and store raw `stop_tab_error` on disk only.

- Batch waits briefly for known composer transitions before stopping. A ready heartbeat is required before another prompt is reserved.

- Preserve a saved image chat if its identity or output no longer matches before deletion. Prepare a fresh image chat only when the current composer is idle and clear.

## 0.1.47 (unreleased)

- If ChatGPT changes the saved image URL before cleanup, preserve that exact completed chat and prepare a fresh composer only after its prompt binding and idle state are reverified. Record the preserved outcome so a batch can continue without resending the prompt.

## 0.1.46 (unreleased)

- New MCP tool `run`: one call submits once (durable `request_id`), waits, saves the image to `out_path`, cleans up and recovers. Returns `done`, `failed` or a resumable `running`, with a `cause` code and `safe_to_retry`.
- False stalls: the worker reloads the exact bound chat in a visible tab after 150 s without an image and before any timeout, then collects the finished image. Recovered outputs now send their durable phase receipts.
- A failed timed-out-chat delete marks the job `preserved` and no longer blocks pairing or the queue. A finished image found during that delete is collected from the same chat; its replacement is canceled.
- Chat delete finds the current header menu (`app-shell-header-context-menu-surface`).

## 0.1.45 (unreleased)

- Apply the owner's saved-chat cleanup policy to new owned image jobs only after verified durable output; batch jobs also require their verified run-folder copy. Failed, uncertain and incomplete jobs preserve their chats.
