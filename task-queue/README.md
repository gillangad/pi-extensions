# task-queue

Task queue mode for Pi coding agent.

## Overview

`task-queue` turns queued execution into a single toggle command.

When `/taskq` is ON:
- normal interactive messages are captured into `qlist.md` as unchecked checklist points
- the extension auto-starts a hidden worker run whenever Pi is idle and runnable points exist
- new points typed during an active run are appended without creating normal chat prompts
- the worker is repeatedly reminded to re-read `qlist.md` after each point and before stopping

When `/taskq` is OFF:
- capture stops immediately
- no new worker runs are started
- if a run is already active, it is allowed to finish gracefully

## Tools

This extension does not register custom LLM tools.

It ensures these built-in tools are active:
- `read`
- `edit`
- `write`

## Command

### `/taskq`
- Purpose: Toggle Task Queue mode on/off (capture + auto-worker)
- Behavior when turning ON:
  - ensures `qlist.md` exists in the current project
  - starts queue capture for non-slash interactive input
  - auto-starts processing if unchecked runnable points already exist
- Behavior when turning OFF:
  - stops capture immediately
  - if currently running, enters "stop after run" mode and does not abort the active run
  - prevents auto-restart after the active run ends

## File Format

Queue file: `qlist.md`

Unchecked points:

```md
- [ ] explain the auth flow
- [ ] add login integration tests
```

Completed points:

```md
- [x] explain the auth flow
  - answer: auth starts in `auth.ts`, then session middleware validates tokens.

- [x] add login integration tests
  - result: added two tests for cookie + refresh token paths.
```

Blocked points:

```md
- [ ] fix flaky CI job
  - blocker: need failing remote CI logs first.
```

## Widget

A structured widget is shown above the input while capture is ON or a run is active.

It renders:
- mode (`RUNNING` / `IDLE`, plus `stop after run` when applicable)
- queue summary (`pending`, `done`, `blocked`, `total`)
- current point (`now`)
- pending points (numbered)
- recent completed points with answer/result notes

The widget is parsed from checklist structure, not rendered as raw markdown tail.

## Notes

- Source of truth is always `qlist.md`.
- Same-run pickup of new points is strongly encouraged via hidden run prompt + per-turn hidden reminders.
- If only blocked points remain, auto-worker pauses instead of looping forever.
