# Skills of additional directories

A session can use the skills stored in its additional directories. Each session gets only the skills of its own directories, even when several sessions run in one codex-acp process. ACP v1 and v2 behave the same.

## Which skills a session gets

For each additional directory of `session/new`, the session gets the skills in `<directory>/.agents/skills`. The directories come from `additionalDirectories`, or from the legacy `_meta.additionalRoots` when `additionalDirectories` is absent.

The session also gets the skills Codex finds by itself: those of `cwd` and its parent folders, and the user, system, and plugin skills. Skills in the parent folders of an additional directory are not included.

The model sees these skills like any other skill, and a `$skill-name` mention in the prompt uses one. A skill that is added or edited in these folders takes effect from the next turn.

## Restored and forked sessions

The skill directories of a session are fixed when it is created.

| Request | Skills from additional directories |
| --- | --- |
| `session/resume`, `session/load` | Those of the directories the session was created with. |
| `session/fork` | Those of the source session. |

The `additionalDirectories` of these requests still apply to the workspace and the sandbox, but the session gets no skills from them. To use the skills of other directories, create a new session.

A session created by an earlier codex-acp version gets no skills from its additional directories, also after a restore.

## Skill commands

The `$skill` commands and the `/skills` reply list the skills that the session's turns get. The commands come in `available_commands_update` and, in ACP v2, in the setup response.

A skill added, removed, or renamed in an additional directory appears in the commands when they are published again: when the session is opened, or when a skill of `cwd` changes.

For a restored or forked session, the commands find the skill directories in Codex's local session file. If that file cannot be read, for example with a remote session store, the commands list no skills of additional directories, although the turns still get them.

## Why the directories are fixed

Codex binds the skill directories to a session when the session starts, and offers no way to change them later. Earlier codex-acp versions used one skill list for all sessions of the process instead, so a session could get the skills of another session's directories.
