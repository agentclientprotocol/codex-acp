# Permissions

How codex-acp (the adapter) turns an ACP mode into the access settings Codex enforces.

## Terms

**Mode** is the ACP choice that combines approvals (when Codex asks the user) and access (which files Codex can write and whether it can use the network). The adapter translates the selected mode into Codex settings.

Codex accepts access in three forms:

| Form | Example | Codex uses it in |
|---|---|---|
| Sandbox mode | `"workspace-write"` | `config.toml` `sandbox_mode`, `thread/start` and `thread/fork` `sandbox`, `requirements.toml` `allowed_sandbox_modes` |
| Sandbox policy | `{type: "workspaceWrite", writableRoots: [...], networkAccess: false, ...}` | `turn/start` and `thread/settings/update` `sandboxPolicy` |
| Permission profile | `":workspace"`, `"my-profile"` | `config.toml` `default_permissions`, `turn/start`, `thread/settings/update` and `thread/fork` `permissions`, `requirements.toml` `allowed_permission_profiles` |

The three sandbox modes `read-only`, `workspace-write` and `danger-full-access` match the sandbox policy types `readOnly`, `workspaceWrite` and `dangerFullAccess`, and the built-in profiles `:read-only`, `:workspace` and `:danger-full-access`.

- A sandbox mode names only the level. Codex takes the details from `[sandbox_workspace_write]` in the configuration.
- A sandbox policy carries the level and all details. On `turn/start` it replaces the configured details instead of merging with them.
- A permission profile is a named access setup. Custom profiles are defined in `[permissions.<name>]` and can describe access no sandbox mode can, so they have no sandbox mode.

**Workspace roots** are the turn's project folders: `cwd` plus `runtimeWorkspaceRoots`. Workspace-write access can write there. **Writable roots** (`writableRoots`, `writable_roots`) are write grants on top of the workspace.

### Codex configuration

A user configures access with one of two systems. Codex's documentation says not to combine them.

- Legacy: `sandbox_mode` plus the `[sandbox_workspace_write]` table (`writable_roots`, `network_access`, `exclude_slash_tmp`, `exclude_tmpdir_env_var`).
- Profiles: `default_permissions` plus `[permissions.<name>]` tables.

When no profile is selected, Codex applies `:workspace` with the `[sandbox_workspace_write]` settings and adds `writable_roots` to the workspace roots. A profile selected by name, including `:workspace`, ignores `[sandbox_workspace_write]`.

## Modes

| Mode ID | Approvals | Reviewer | Access for prompts and goals |
|---|---|---|---|
| `read-only` | `on-request` | `user` | sandbox policy `readOnly` |
| `workspace-write` | `on-request` | `user` | sandbox policy `workspaceWrite` |
| `agent` (Auto review) | `on-request` | `auto_review` | sandbox policy `workspaceWrite` |
| `agent-full-access` | `never` | `user` | sandbox policy `dangerFullAccess` |
| `external-sandbox` (Host sandbox, opt-in) | `untrusted` | `user` | sandbox policy `externalSandbox` with `networkAccess: "restricted"` |
| `permission-profile:<profile-id>` | from configuration | from configuration | `permissions: "<profile-id>"` |

### Host sandbox

Use this mode when an outer OS sandbox already isolates the adapter and all its children. Codex runs commands without creating a second sandbox, which can fail inside macOS Seatbelt or a restricted Linux namespace. **The host must enforce filesystem and network restrictions.** The adapter cannot verify them. The `restricted` network setting describes the host's policy to Codex.

1. Establish isolation before launching the adapter. If that fails, stop the launch.
2. Set `CODEX_ACP_EXTERNAL_SANDBOX=true` in the adapter's environment. Only the exact value `true` offers the mode. This leaves the default unchanged.
3. Select `external-sandbox` through the [mode option](#selection-over-acp) or set `INITIAL_AGENT_MODE=external-sandbox`. Check the selected mode in the setup response before prompting. Codex does not restore external isolation from disk, so select it again when reopening a closed session.

Codex sends untrusted commands and file changes to the user for approval over ACP. An approval cannot grant access beyond the host's sandbox.

### Permission profile modes

Session setup reads every page of `permissionProfile/list` for the session's `cwd`. Only allowed, user-defined profiles are offered. Built-in IDs starting with `:` and disallowed profiles are omitted.

A profile mode's name is the profile ID. Its description comes from Codex, falling back to `Use the <profile-id> Codex permission profile.` when absent.

## Selection over ACP

ACP v1 setup responses include all modes in `modes.availableModes` and the `mode` select config option. Clients select a mode through `session/set_mode` with `modeId`, or `session/set_config_option` with `configId: "mode"`.

ACP v2 exposes the same modes through the `mode` config option. Select one with `session/set_config_option`, using `configId: "mode"` and `type: "id"`. The response includes the updated config options. ACP v2 has no `session/set_mode` method.

When custom profiles exist, the config option groups entries under **Sandbox Modes** and **Permission Profiles**. Otherwise it keeps a flat list. Selecting an unavailable mode returns invalid params.

The adapter sends the selected permissions to Codex with `thread/settings/update`. A saved thread keeps the selection even if you close the session or restart the adapter before the next prompt. A turn already in progress keeps its original permissions. Codex cannot restore [Host sandbox](#host-sandbox) from disk.

A prompt sent while the change is pending uses the requested mode. If Codex rejects the change, the request fails and the session keeps its previous permissions. If the thread is unloaded after an app-server crash, the adapter keeps the selection locally and sends it with the next turn.

## Initial and restored modes

New sessions keep the sandbox, approval policy and reviewer Codex resolves for the workspace. With no permission settings, the adapter requests Auto review (`agent`) when managed requirements allow it.

For both new and restored sessions, the picker shows the active custom profile or the corresponding built-in mode. A read-only sandbox stays `read-only`. Workspace access with a human reviewer is `workspace-write`, while automatic review is `agent`. Full access is `agent-full-access`. If no available mode represents the resolved permissions, setup fails with `-32600`.

`INITIAL_AGENT_MODE` overrides the active profile when set to an available mode ID. Clients can explicitly select a different available mode in the setup request's `configOptions` or after opening the session.

If Codex refuses to save an available mode during [session setup](session-options.md#apply-initial-values), the adapter keeps the requested mode and sends it again with the next turn. This prevents a failed save from silently reverting to broader permissions.

## Managed requirements

Admins restrict access in `requirements.toml`, MDM or the ChatGPT workspace. Session setup and `session/options` read them through `configRequirements/read`.

Codex rejects every turn whose approval policy, approvals reviewer or sandbox mode the requirements do not allow. So the adapter omits the built-in and custom modes that use a disallowed value of `allowedApprovalPolicies`, `allowedApprovalsReviewers` or `allowedSandboxModes`. For example, `allowed_approvals_reviewers = ["user"]` removes `agent` (Auto review), and sessions start in `workspace-write`. Selecting an omitted mode returns invalid params. If no ordinary mode is allowed, the adapter still lists the ordinary modes. This fallback never adds Host sandbox.

`allowed_permission_profiles` lists the allowed profiles. Codex also applies it to a sandbox policy by treating the policy as a built-in profile:

| Sandbox policy | Treated as | Rejected when |
|---|---|---|
| `readOnly` without network | `:read-only` | the profile is not allowed |
| `workspaceWrite` without network | `:workspace` | the profile is not allowed, or a writable root is not a workspace root |
| `dangerFullAccess` | `:danger-full-access` | the profile is not allowed |
| `readOnly` or `workspaceWrite` with network access | none | always |
| `externalSandbox` | none | always |

After the check, Codex drops the writable roots, and the workspace roots grant the write access. The adapter hides Host sandbox whenever `allowed_permission_profiles` is set. Other built-in modes remain listed and Codex rejects their turns when the matching built-in profile is not allowed.

## Applying permissions

Session setup passes `additionalDirectories` alongside `cwd` as `runtimeWorkspaceRoots`, so Codex applies the thread's permissions to the extra directories.

On macOS, the Codex sandbox can reject a writable root that contains a symlink. The adapter resolves the project's `cwd` when the session opens and uses that directory for the primary workspace root, prompts and goals. It leaves symlinks in `additionalDirectories` and configured `writable_roots` for Codex to handle.

Project settings, trust checks and named permission profiles still use the requested path. If the link disappears or points elsewhere, ordinary commands keep running in the original directory. Selecting or reapplying a named profile and recovering from an app-server restart require reopening the session, since these operations reload project settings.

Until a mode is explicitly selected, prompts and goals send no `sandboxPolicy`, `permissions` or approval settings. The thread keeps what Codex resolved from the configuration, including restrictions the picker cannot express.

After a mode is selected, ordinary prompts and goals use the same permission settings.

- `workspace-write` and `agent` send a `workspaceWrite` sandbox policy. Since it replaces the configured details, the adapter copies `writable_roots`, `network_access`, `exclude_slash_tmp` and `exclude_tmpdir_env_var` from `[sandbox_workspace_write]` in the Codex configuration and `CODEX_CONFIG`.
- `read-only`, `agent-full-access` and `external-sandbox` send their fixed sandbox policy.
- A custom profile sends its ID as `permissions` without a `sandboxPolicy`. Custom modes take `approval_policy` and `approvals_reviewer` from the workspace configuration. Absent or null values default to `on-request` and `user`. The previous turn's approval overrides do not change these defaults.

Ordinary prompts pass these settings on `turn/start`. Each prompt sends `cwd` and the additional directories as `runtimeWorkspaceRoots`, so a live resume drops directories the client removed. For a symlinked macOS project, the adapter sends those roots on the local execution environment so Codex can look up profiles through the requested path. Workspace-write modes include configured writable roots in that list so managed `allowed_permission_profiles` accepts them.

Codex starts [goal turns](air-extensions.md#goal) itself. Before `/goal <objective>` or `/goal resume`, the adapter applies the selected mode with `thread/settings/update` and waits for success before sending `thread/goal/set`. The same applies to `_session/goal` actions `set` and `resume`. On macOS, a symlinked workspace also needs a working directory update after the profile lookup. These updates use the thread's existing workspace roots. If Codex rejects the permissions, the request fails and the adapter does not start or resume the goal. Pausing and clearing a goal leave permissions unchanged.

On `session/fork`, the adapter sends `thread/fork` without access settings, so the fork inherits the source thread's permissions. The exception is a source session that is open in this adapter process and in which the client explicitly selected a mode. In that case `thread/fork` receives the selected mode's profile, approval policy and reviewer. For a configured workspace sandbox, the adapter sends `sandbox: "workspace-write"` because `:workspace` ignores `[sandbox_workspace_write]`. If Codex substitutes another profile, the adapter releases the fork and returns `-32600`.

Host sandbox has no Codex profile or `thread/fork` sandbox selector. The adapter applies it to the new thread with `thread/settings/update` before returning the fork. If Codex rejects the update, the adapter releases the fork and returns the error.

The profile and workspace-root fields belong to Codex's experimental schema, like `allowedApprovalsReviewers`. The adapter declares these extensions separately because `npm run generate-types` generates the stable schema.
