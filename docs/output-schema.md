# JSON output for one prompt

A client can ask Codex to constrain the final assistant message of a turn to a JSON
schema. Check for an object at the following path in the `initialize` response first.

| Protocol | Capability |
| --- | --- |
| ACP v1 | `agentCapabilities.sessionCapabilities._meta.outputSchema` |
| ACP v2 | `capabilities.session._meta.outputSchema` |

For an ordinary model prompt, put the schema object in the `session/prompt` params.

```json
{
  "sessionId": "example",
  "prompt": [{ "type": "text", "text": "Count the words in 'one two three'." }],
  "_meta": {
    "codex": {
      "outputSchema": {
        "type": "object",
        "properties": { "count": { "type": "integer" } },
        "required": ["count"],
        "additionalProperties": false
      }
    }
  }
}
```

The adapter sends the object to Codex as `turn/start.outputSchema`. It ignores
missing, null and non-object values, including arrays. The next prompt starts
without a schema unless it supplies its own. Local commands and input steered
into a running turn do not set a new output format.

Codex and the selected provider determine which schemas they accept. Errors
follow the usual prompt failure path. The reply still arrives as assistant text.
Wait for successful completion and validate the final text before using it.
