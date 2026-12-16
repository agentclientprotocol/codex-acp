# Permission profiles

Codex permission profiles appear alongside the adapter's existing modes. Session setup reads every page of `permissionProfile/list` for the session's `cwd`. Only allowed, user-defined profiles are offered; built-in IDs starting with `:` and disallowed profiles are omitted.

Each profile's mode ID is `permission-profile:<profile-id>`. Its name is the profile ID, and its description comes from Codex, falling back to `Use the <profile-id> Codex permission profile.` when absent.

## Selection over ACP

ACP v1 setup responses include profiles in `modes.availableModes` and the `mode` select config option. Clients can select a profile through `session/set_mode` with `modeId`, or `session/set_config_option` with `configId: "mode"` and `value: "permission-profile:<profile-id>"`.

ACP v2 exposes the same modes through the `mode` config option. Select a profile with `session/set_config_option`, using `configId: "mode"`, `type: "id"`, and `value: "permission-profile:<profile-id>"`. The response includes the updated config options. ACP v2 has no `session/set_mode` method.

When custom profiles exist, the config option groups entries under **Sandbox Modes** and **Permission Profiles**. Otherwise it keeps the existing flat list. Selecting an unavailable mode returns invalid params.

## Initial and restored modes

New sessions keep the sandbox, approval policy and reviewer Codex resolves for the workspace. With no permission settings, the adapter requests Auto review (`agent`) when managed requirements allow it.

For both new and restored sessions, the picker shows the active custom profile or the corresponding built-in mode. A read-only sandbox stays `read-only`. Workspace access with a human reviewer is `workspace-write`, while automatic review is `agent`. Full access is `agent-full-access`. If no available mode represents the resolved permissions, setup fails with `-32600`.

`INITIAL_AGENT_MODE` overrides the active profile when set to an available mode ID. Clients can explicitly select a different available mode in the setup request's `configOptions` or after opening the session.

## Managed requirements

Session setup and `session/options` also read `configRequirements/read`. Codex rejects every turn whose approval policy, approvals reviewer or sandbox mode the managed requirements (`requirements.toml`, MDM or the ChatGPT workspace) do not allow. So the adapter omits the built-in and custom modes that use a disallowed value of `allowedApprovalPolicies`, `allowedApprovalsReviewers` or `allowedSandboxModes`. For example, `allowed_approvals_reviewers = ["user"]` removes `agent` (Auto review), and sessions start in `workspace-write`. Selecting an omitted mode returns invalid params.

Every mode stays offered when Codex reports no requirements, when the request fails, or when the requirements allow none of the modes. `allowedApprovalsReviewers` belongs to Codex's experimental schema, like the permission fields below.

## Applying permissions

Session setup passes `additionalDirectories` alongside `cwd` as `runtimeWorkspaceRoots`. This keeps configured writable roots and lets Codex apply the thread's permissions to the extra directories.

Until a mode is explicitly selected, prompts leave the thread's profile, sandbox and approvals untouched. This preserves restrictions that the picker cannot express.

Selecting `workspace-write` or `agent` applies the mode's approval settings and honors `[sandbox_workspace_write]` from Codex configuration and `CODEX_CONFIG`. Both modes respect `writable_roots`, `network_access`, `exclude_slash_tmp` and `exclude_tmpdir_env_var`. Extra directories remain part of the workspace.

Selecting a custom profile sends its ID as `turn/start.permissions` without a legacy `sandboxPolicy`. Custom modes take `approval_policy` and `approvals_reviewer` from the workspace configuration. Absent or null values default to `on-request` and `user`. The previous turn's approval overrides do not change these defaults.

A fork inherits the source thread's permissions unless the adapter has a local mode selection. In that case `thread/fork` receives the selected profile, approval policy and reviewer. For a configured workspace sandbox, the adapter sends `sandbox: "workspace-write"` because Codex's `:workspace` profile ignores `[sandbox_workspace_write]`. If Codex substitutes another profile, the adapter releases the fork and returns `-32600`.

The profile and workspace-root fields belong to Codex's experimental schema. The adapter declares these extensions separately because `npm run generate-types` generates the stable schema.
