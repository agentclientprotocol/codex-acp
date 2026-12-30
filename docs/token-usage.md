# Token usage

A prompt can make several model calls. ACP v1 clients can opt in to per-call reports during initialization. ACP v2 clients receive them automatically.

| Client | Token report |
| --- | --- |
| ACP v1 with `clientCapabilities.session.tokenUsage` omitted or `null` | One total in the deprecated `PromptResponse.usage` field. |
| ACP v1 with `clientCapabilities.session.tokenUsage: {}` | One `token_usage` update per [measured call](#model-calls). The prompt response omits `usage`. |
| ACP v2 | One `token_usage` update per [measured call](#model-calls), with no opt-in. The idle update omits `usage`. |

The ACP SDK removed `PromptResponse.usage` in 2.16.0. The adapter temporarily preserves it on the wire for older v1 clients. To migrate, handle `token_usage` on `session/update` and advertise `clientCapabilities.session.tokenUsage: {}` in `initialize`.

## Model calls

Each experimental `token_usage` update reports one model call, or several when Codex reports them as one change of the thread total.

```json
{
  "method": "session/update",
  "params": {
    "sessionId": "session-1",
    "update": {
      "sessionUpdate": "token_usage",
      "usage": {
        "totalTokens": 50,
        "inputTokens": 40,
        "cachedReadTokens": 30,
        "cachedWriteTokens": 0,
        "outputTokens": 10,
        "thoughtTokens": 4
      }
    }
  }
}
```

Here, 30 of the 40 input tokens came from the cache and four of the ten output tokens went to reasoning. Add only input and output to get the total.

The adapter sends each measured call on the session that made it, including an exposed subagent's own session. Calls for a turn arrive before the v1 prompt response or the v2 idle update. A history replay does not repeat calls.

Codex sometimes resends a thread's last call when the next request starts. The adapter skips repeated totals and treats an initial report before model output on a resumed or forked thread as inherited history. It also skips synthetic context-overflow counts. Codex does not identify the model in these notifications, so the adapter omits `model`.

An update from a Codex notification holds the change of the thread total since the last one, so it also covers an incomplete response, which Codex adds to the total only. If the adapter knows no earlier total, as on a subagent, resumed or forked thread, or if the total went backwards, the update holds the last call that Codex names.

Codex leaves the call of a remote context compaction out of its notifications and totals. The adapter reads that call from the thread's rollout and reports it at the end of the turn. The prompt totals include it only for the session's own thread, not for a subagent. If the adapter cannot read the rollout, or attaches after the compaction, the call is missing.

Calls in hidden threads, such as title generation, are outside this stream.

## Context window

On both versions, `usage_update` reports `used` from the last request and `size` from the model's context window. The adapter waits until it knows both counts and the size is positive. A missing window does not suppress `token_usage`. The adapter omits `cost` and `cumulativeUsage`.

## Prompt totals

The legacy v1 `usage` field reports the prompt total, including calls measured before cancellation. It is `null` when Codex reported no usage for the prompt.

The [`_meta.quota` extension](air-extensions.md) reports the same prompt total on the v1 response and v2 completion, even for clients receiving per-call updates. Adding it to those updates would count tokens twice.

Both `usage.inputTokens` on the legacy response and `_meta.quota.token_count.inputTokens` count fresh input only. Cache reads and writes have their own fields. For a prompt with just the call above, the prompt total reports 10 fresh input tokens. The call reports 40 input tokens including the 30 cache reads.
