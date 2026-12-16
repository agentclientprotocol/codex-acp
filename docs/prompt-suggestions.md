# Prompt suggestions

To request a suggested follow-up after a successful turn, advertise
`session.promptSuggestions: {}` in the client capabilities at initialization
(`clientCapabilities` in ACP v1, `capabilities` in v2). This feature is experimental.
Explain the cost before enabling it. Each eligible turn can make one extra
`thread/sample` model request against the user's plan. The sample uses the
completed turn on the session's thread and does not run tools.

The adapter delivers the suggestion in a session update after the turn ends.

```json
{"sessionUpdate":"prompt_suggestions_update","suggestions":[{"prompt":[{"type":"text","text":"Run the tests"}]}]}
```

Show it in an empty composer and let the user accept it as editable text.
An empty `suggestions` array clears a previous suggestion. The adapter clears it when
another prompt starts, drops late results and suppresses duplicate updates.
Plan mode and interrupted or failed turns do not trigger sampling.

With both capabilities the adapter sends only the ACP update. Clients using
[the AIR extension](air-extensions.md#predicted-follow-up-prompt) alone keep their
existing metadata format. Clients advertising neither receive no predictions.
Set `CODEX_ACP_PROMPT_SUGGESTIONS=false` to disable sampling for both formats.
