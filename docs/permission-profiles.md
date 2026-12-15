# Permission profiles

Codex permission profiles appear alongside the adapter's existing modes. Session setup reads every page of `permissionProfile/list` for the session's `cwd`. Only allowed, user-defined profiles are offered; built-in IDs starting with `:` and disallowed profiles are omitted. `permissionProfile/list` does not read thread config, so the adapter passes the `permissions` table of `CODEX_CONFIG` to the app-server at startup, and the profiles defined there are listed too.

Each profile's mode ID is `permission-profile:<profile-id>`. Its name is the profile ID, and its description comes from Codex, falling back to `Use the <profile-id> Codex permission profile.` when absent.

## Selection over ACP

ACP v1 setup responses include profiles in `modes.availableModes` and the `mode` select config option. Clients can select a profile through `session/set_mode` with `modeId`, or `session/set_config_option` with `configId: "mode"` and `value: "permission-profile:<profile-id>"`.

ACP v2 exposes the same modes through the `mode` config option. Select a profile with `session/set_config_option`, using `configId: "mode"`, `type: "id"`, and `value: "permission-profile:<profile-id>"`. The response includes the updated config options. ACP v2 has no `session/set_mode` method.

When custom profiles exist, the config option groups entries under **Sandbox Modes** and **Permission Profiles**. Otherwise it keeps the existing flat list. Selecting an unavailable mode returns invalid params.

## Initial and restored modes

New sessions select the active custom profile reported by Codex when available. Otherwise they start in `agent` (Auto review), or the first of `workspace-write`, `read-only` and the remaining modes when managed requirements remove it.

Loading, resuming or forking a session keeps the permissions Codex resolves for the thread. The picker shows the active custom profile or the corresponding built-in mode. A read-only sandbox stays `read-only`. Workspace access with a human reviewer is `workspace-write`, while automatic review is `agent`. Full access is `agent-full-access`. If the restored permissions cannot be represented by an available mode, setup fails with `-32600` rather than silently selecting a writable default.

`INITIAL_AGENT_MODE` overrides the active profile when set to an available mode ID. Clients can explicitly select a different available mode in the setup request's `configOptions` or after opening the session.

## Managed requirements

Session setup and `session/options` also read `configRequirements/read`. Codex rejects every turn whose approval policy, approvals reviewer or sandbox mode the managed requirements (`requirements.toml`, MDM or the ChatGPT workspace) do not allow. So the adapter omits the built-in and custom modes that use a disallowed value of `allowedApprovalPolicies`, `allowedApprovalsReviewers` or `allowedSandboxModes`. For example, `allowed_approvals_reviewers = ["user"]` removes `agent` (Auto review), and sessions start in `workspace-write`. Selecting an omitted mode returns invalid params.

Every mode stays offered when Codex reports no requirements, when the request fails, or when the requirements allow none of the modes. `allowedApprovalsReviewers` belongs to Codex's experimental schema, like the permission fields below.

## Applying permissions

Resume and fork send `cwd` and additional directories as `runtimeWorkspaceRoots`, not as writable grants. Codex inherits the source thread's permissions unless the adapter has a local mode selection. In that case `thread/fork` receives the selected profile ID, approval policy and reviewer. If Codex substitutes another profile, the adapter releases the fork and returns `-32600`.

Until a mode is explicitly selected, prompts on a restored thread leave its profile, sandbox and approvals untouched. This preserves restrictions that the picker cannot express. Selecting a custom profile sends its ID as `turn/start.permissions`, without a legacy `sandboxPolicy`.

The profile and workspace-root fields belong to Codex's experimental schema. The adapter declares these extensions separately because `npm run generate-types` generates the stable schema.

## Approval settings

Custom modes take `approval_policy` and `approvals_reviewer` from the effective, cwd-aware `config/read` response. Absent or null values default to `on-request` and `user`. The previous turn's approval overrides do not change these defaults. The existing built-in ACP modes keep their own approval and sandbox settings.

A Codex permission profile has no approval settings of its own: Codex takes them from each turn request. To give profiles different ones, set `CODEX_ACP_PERMISSION_PROFILE_APPROVALS` to a JSON object keyed by profile ID. Each entry takes an optional `approvalPolicy` and `approvalsReviewer`, with the values of `turn/start`:

```json
{
  "asks": {"approvalPolicy": "on-request", "approvalsReviewer": "user"},
  "reviewed": {"approvalPolicy": "on-request", "approvalsReviewer": "auto_review"}
}
```

A field an entry omits, and a profile with no entry, keep the defaults above. Managed requirements are checked against the resulting values. An entry for a profile that is not listed has no effect. An unknown key or value stops the adapter at startup instead of falling back to the defaults.
