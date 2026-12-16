# Ephemeral sessions

ACP v1 and v2 clients can opt into an in-memory Codex thread at session creation. No extra capability negotiation is required. Send `session/new` with the normal request fields and this metadata:

```json
{
  "_meta": {
    "codex": {
      "ephemeral": true
    }
  }
}
```

The response is the normal ACP session response. Use the returned session ID for prompts while the session is live. The Codex thread has no persisted rollout, so clients should not expect to find it in history or resume it later.

Omit `_meta.codex.ephemeral` or set it to `false` to keep normal persistence. If the field is present in the Codex metadata object but is not a boolean, the adapter returns `invalidParams` without starting a thread. Other Codex metadata keys are ignored by this option.
