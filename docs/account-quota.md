# Account quota

The adapter advertises `quota: {}` in v1 `agentCapabilities` and v2 `capabilities`. After initialization a client can call `quota/status` with `{}`, even before opening a session. The response is a full snapshot of the account allowances Codex reports. For example, a plan with one five-hour window can return the following snapshot.

```json
{
  "pools": [
    {
      "poolId": "codex",
      "label": "Codex",
      "meters": [
        {"meterId": "primary", "label": "5h limit", "usedPercent": 42, "window": "PT5H", "resetsAt": "2026-10-06T18:00:00Z"}
      ]
    }
  ]
}
```

A successful read replaces the previous snapshot, including pools and meters that disappeared. An account or provider without a quota source returns `{"pools":[]}`. A required sign-in can return `-32000`. Other read failures return a request error, so the client can show quota as unknown and continue using the connection.

The connection can also receive `quota/status_update` with the same shape. Each notification covers all known pools. The adapter merges rolling updates for individual Codex buckets, sends changes once, and clears the previous account's pools on account or provider changes. Session replay includes no account quota notifications.

## Pools and meters

- Each Codex rate-limit bucket has a stable pool ID and up to two meters, `primary` and `secondary`. Each can report its used percentage, window length and reset time. A known window includes the same `label` shown by `/status`. Use `window` to identify the duration. For example, `primary` can be a weekly limit (`P7D`) on a plan with no five-hour window. The adapter reports the plan's availability when Codex supplies it.
- The `credits` pool can report a `balance` in credits and a monthly `spend_cap` in the unit Codex supplies, including USD. Unlimited credit balances omit the balance meter. Unlimited caps omit the numeric limit. A rounded spending percentage alone does not establish that the cap blocks work.
- The provider's unavailable measurements are omitted. The session's context-window usage and per-turn token counts have their own ACP updates.

## Quota failures

A prompt that exhausts account usage, an API-key budget, a project budget or an organization budget reports `-32003` with a readable message. In v1 this is the error response to `session/prompt`. In v2 a refusal before insertion is a request error. After insertion the client receives an idle `state_update` with `stopReason: "error"` and the error. A retry that succeeds does not fail the prompt.

When the failing allowance is identifiable, `error.data` can include `poolId`, `meterId` and `resetsAt`. Two exhausted windows in a plan must both reset. If exhausted credits provide another way to pay, the earlier of the two pools' recovery times can allow the retry. A provider spend error that identifies no meter carries no guessed reset time.

For the full wire contract, see the [ACP quota specification](https://agentclientprotocol.com/rfds/quotas-and-limits).
