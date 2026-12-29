# Pi background compaction

Prepare a summary while you work. At 60% of the context window or 85% of the automatic threshold, whichever comes first, this extension uses Pi's current model, thinking level and built-in compaction prompt. At Pi's automatic threshold, it uses a ready summary or waits for a matching request already in progress.

If Pi's cut point has advanced, one more request summarizes only the messages between the two cut points. This second pass runs while you wait. It appends the updates without rewriting the original summary. The second pass asks the model to identify superseded decisions, verified outcomes and remaining priorities. Explicit updates take precedence over earlier entries. To save input tokens, this pass doesn't receive the earlier summary, so it may not resolve references like “use the other option.”

Pi keeps recent messages verbatim using its normal `keepRecentTokens` setting (20,000 by default, adjusted to a message boundary). File lists cover both parts.

Both passes keep the beginning and end of long tool results within Pi's 2,000-character summary limit, marking the omitted middle. This affects only the summary prompt, not saved messages. Manual compaction and overflow recovery stay with Pi. If a provider stalls during the wait, you can cancel compaction in Pi. The extension does not impose a separate timeout.

## Use

Link this directory as `~/.pi/agent/extensions/background-compact` and restart Pi or run `/reload`. Background compaction starts automatically in every session that loads the extension. No command is needed.

- `/bg-compact shadow` prepares a summary and reports whether it was ready. Pi still generates the actual summary.
- `/bg-compact on` lets Pi wait for and use a background summary if the session, branch, model, settings and retained context checks pass.
- `/bg-compact` shows the current mode and status.
- `/bg-compact off` discards pending work and stops preparing summaries until you reload or change sessions.

Background requests consume model quota. Shadow mode does extra work by design. In active mode, an unused or cancelled request can still cost quota. Changing sessions or reloading turns background compaction back on.

In active mode, Pi saves the completed first pass as a custom entry in the session file. It stays out of model context and is retained with the session, even after use. No separate cache file is created. In-memory sessions and shadow mode do not save summaries.

On restart or reload, the extension checks the active branch, session, summarized messages, model, thinking level and compaction settings. A matching summary can be reused without paying for the first pass again. New messages still go through the incremental pass when needed. A context edit, later compaction, or switching to off or shadow prevents reuse. Check `/bg-compact` for “restored from session”.

Providers may resolve a model alias to a dated name. The extension checks the requested model and provider, and records usage under the name the provider reports. It rejects configured fallback names, including names with a `-YYYY-MM-DD` or `-YYYYMMDD` suffix. Pi can't distinguish an undeclared provider substitution from an alias.

On reload, session switch or quit, the extension cancels any background request and waits up to one second for final usage. Usage received during that window counts toward the original session. Later responses are ignored, so Pi's totals may omit charges if a provider ignores cancellation. Normal turns don't wait for cancellation.

Pi handles compaction normally when the summary is missing, incomplete or stale. This extension skips virtual models and histories containing context edits. It carries forward file lists from its own checkpoints while loaded, including when falling back to Pi.

## Offline check

With `@earendil-works/pi-coding-agent` installed globally through npm, run `node e2e.mjs`. It loads the extension in an isolated Pi session with a simulated provider and temporary global extensions directory.
