# task-queue: Working Model

## Intent

`task-queue` is a single-toggle queue worker.

It is designed to:
- capture follow-up thoughts as checklist points in `qlist.md`
- auto-start processing when Pi is idle
- keep draining queued points while capture mode stays ON
- show a structured queue/status widget above the input

## Flow

### 1) `/taskq` ON
- Ensures `qlist.md` exists
- Turns capture ON
- Starts a file watcher for live widget updates
- Ensures `read`, `edit`, and `write` are active
- Auto-starts a run if runnable unchecked points exist

### 2) Input interception while ON
- Interactive non-slash input is appended as `- [ ] ...`
- Normal chat send is suppressed
- Widget refreshes immediately
- If Pi is idle and not already running, worker run starts automatically

### 3) During a run
- New typed points are appended to `qlist.md`
- A hidden per-turn reminder tells Pi to re-read `qlist.md` before stopping
- Pi is instructed to process unchecked points in order and write answers/results/blockers under each point

### 4) End of run
- If capture is still ON and runnable unchecked points remain, the extension auto-starts the next run
- If only blocked points remain, it pauses and reports blocked status
- If queue is clear, it reports clear status

### 5) `/taskq` OFF
- Capture turns OFF immediately
- If a run is active, it is not aborted
- Active run finishes, then no auto-restart occurs (stop-after-run behavior)

## Widget model

Widget is structured (parsed) rather than raw markdown tail:
- mode + capture state
- queue summary counts
- current point (`now`)
- pending list (numbered)
- recent done list with answer/result/blocker notes

## Constraints

- `qlist.md` remains the source of truth.
- Same-run pickup is best-effort at model level, strengthened by hidden reminders and run-end auto-restart.
- Blocked points remain unchecked until resolved by user or new context.
