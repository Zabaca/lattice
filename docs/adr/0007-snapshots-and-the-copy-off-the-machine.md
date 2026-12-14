# 7. The store is snapshotted daily and copied to another machine whole or not at all

Status: accepted, 2026-11-01 (the cutover, commit 9398033; the whole-or-nothing copy, commit d4c4a14). Recorded after the fact. The decision to copy off the machine was the owner's, made during the cutover; ADR 0001 lists it as a consequence.

## Context

The store is the only copy of the notes (ADR 0001). Snapshots on the same disk guard against a bad day and not against losing the machine. A copy sent over a network can fail in ways that leave a bad file on the far side, and several sessions' servers share one home and can each try to send the same snapshot.

## Decision

- The server takes a snapshot (`VACUUM INTO`, one consistent read) before the first write of each local day, keeping the last 30. `lattice backup` takes one on demand, keeping the last 30 of those. The two kinds are pruned apart, so a run of manual backups never pushes the daily window out.
- With `LATTICE_BACKUP_REMOTE` set to `user@host:folder`, the server copies the day's snapshot over ssh in the background, and `lattice backup` can do it on demand. The file is streamed with its size and SHA-256 into a hidden name of that attempt's own; the far side renames it into place only when both match and removes it on any other ending, so the folder holds only whole snapshots, newest 30 of each kind.
- A copy first creates a lock file for its snapshot, exclusively, so other servers wait instead of sending the same file again; a lock whose process is gone or that is older than a copy may run is ignored.
- A copy never costs a write: it is not awaited, a failure is recorded, and the next write retries once 15 minutes have passed. `stats` and `lattice status` report the last good copy and its age, and the last error.
- Nothing is scheduled: no LaunchAgent, no cron entry. The write of the day is the trigger.

## Consequences

- If no write happens on a day, no snapshot is taken that day: the trigger is the day's first write.
- A host that is down is asked a few times a day, never once per write.
- The remote machine needs only ssh and a folder.
- There is no restore command: getting a snapshot back is copying it over `store.db`.

## Alternatives considered

A scheduled job (LaunchAgent or cron entry): not built; the build chose to install nothing and to hang the snapshot on the day's first write. The reason is not written down in the commits. Streaming straight to the final name: rejected after review found that a stream cut short could leave a truncated file counted as a good snapshot.
