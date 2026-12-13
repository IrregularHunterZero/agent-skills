# Sandbox ACL guard

Repairs the ACL entry and Low integrity label that DSH's Windows sandbox leaves on a
workspace directory.

## Why

On Windows, DSH's sandbox keeps a standing write SID and ACE on the workspace root and tags
the whole tree `Low` integrity. That is by design inside a confined session — but the label
and the entries survive the session, a crash, and a workspace move. Any other program whose
directory tree is that workspace inherits the label, and integrity-sensitive programs can
fail during initialization without writing a log. This plugin removes the residue so DSH can
coexist with everything else on the machine.

## What it touches

Only this signature:

- explicit ACE: `Everyone` → `Deny DeleteSubdirectoriesAndFiles`
- explicit ACE: `S-1-4-*` → `Allow` (an unresolvable sandbox SID)
- integrity label: `Low Mandatory Level`

It backs up the original SDDL and `icacls` output under
`<workspace>/.dsh-acl-backup-<timestamp>/` before changing anything, and never touches file
contents, owners, or unrelated permissions.

## When it runs

1. About 1.5 s after the plugin loads — this removes residue left by the previous run,
   before the new session provisions its own grant;
2. When the plugin is disposed, and on Host process exit.

It does not run periodically: during a confined session the standing ACE and label are
needed, so cleaning mid-session would break the sandbox's own writes.

## Configuration

```yaml
- id: sandbox-acl-guard
  name: '@local/dsh-sandbox-acl-guard'
  config:
    enabled: true          # false disables the plugin entirely
    delayMs: 1500          # startup sweep delay
```

Extra directories come from a machine-local file beside this plugin, not from the tracked
patch, so personal paths never enter the repository:

```
plugins/sandbox-acl-guard/paths.local.json     # untracked, see .gitignore
plugins/sandbox-acl-guard/paths.example.json   # tracked template
```

```json
{ "paths": ["D:/some/old/workspace"] }
```

A bare JSON array works too. The file is re-read on every sweep, so editing it needs no
reload; `paths` in the Loader row is still honoured and merges with it. Workspace registry
paths are always added automatically.

## Limitations

- Windows only; on other platforms it does nothing useful.
- It cannot clean mid-session residue and re-clean a directory that a running confined
  session is using.
- A hard kill of the Host process skips both hooks; the residue is removed on the next
  start instead.
- Removing the standing ACE does not change the sandbox's behavior: it re-creates the ACE
  the next time a confined command runs.
