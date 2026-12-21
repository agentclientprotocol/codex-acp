# Skills of additional directories

A session can use the skills stored in its additional directories. The turns of each session get only the skills of its own directories, even when several sessions run in one codex-acp process. ACP v1 and v2 behave the same.

## Which skills a session gets

For each additional directory of the request that opened the session, the session gets the skills in `<directory>/.agents/skills`. The directories come from `additionalDirectories`, or from the legacy `_meta.additionalRoots` when `additionalDirectories` is absent.

| Request | Skills from additional directories |
| --- | --- |
| `session/new` | Those of the directories of the request. |
| `session/resume`, `session/load` | Those of the directories of the request, whatever the session had before. |
| `session/fork` | Those of the directories of the request, whatever the source session has. |

A request without additional directories gives the session no skills from additional directories.

The session also gets the skills Codex finds by itself: those of `cwd` and its parent folders, and the user, system, and plugin skills. Skills in the parent folders of an additional directory are not included.

The model sees these skills like any other skill. A `$skill-name` mention in the prompt gives the turn the whole `SKILL.md`. A skill that is added or edited in these folders takes effect from the next turn.

A session created by codex-acp 2.16 also keeps the directories it was created with in Codex. The model sees those skills twice, and a `$skill-name` mention gives the turn only the first 8,000 bytes of such a skill. A new session does not have this limit.

## How sessions keep their own skills

Codex has one list of skill folders for the whole app-server process. Before a prompt turn starts, codex-acp sets the list to the folders of the session. A turn of a session with other folders starts only after Codex has built the running start's turn, so a prompt can wait briefly while another session starts its turn. Turns of sessions with the same folders start together.

Turns that Codex starts by itself get the folders set last, which can be those of another session. These are reviews, goal turns, turns that continue after a subagent reports back, and the turns of subagents. For `/review` and `/goal`, codex-acp sets the folders of the session first, but a prompt of another session can change them before Codex starts the turn.

Codex can also give a thread its own skill folders, but it cuts a mentioned skill from such a folder to 8,000 bytes, so codex-acp does not use them.

## Skill commands

The `$skill` commands and the `/skills` reply list the skills of `cwd` and of the additional directories of the session. The commands come in `available_commands_update` and, in ACP v2, in the setup response.

A skill added, removed, or renamed in an additional directory appears in the commands when they are published again: when the session is opened, or when a skill of `cwd` changes.
