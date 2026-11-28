# Policy reference

Two files describe a tree. Finding them takes no flags: the search starts at the
audit root and climbs, so auditing `studio/video` obeys `studio/layout.policy.yml`
the way `.git` is found. An explicit `--policy` still wins.

Without a policy anywhere above the tree, no rule runs and the report says so. That
`pass` is not a verdict about the tree; it is the absence of one.

A policy only enforces what it names: a four-line file that declares `duplicates`
runs `duplicates` and nothing else. Declaring a rule without `enabled` turns it on;
declaring it with `enabled: false` keeps it off.

- `layout.policy.yml` — where things belong, and which of the nine rules are on.
- `layout.registry.yml` — every large file that is allowed to stay, with a purpose.

Both are plain YAML. The engine prefers the [`yaml`](https://www.npmjs.com/package/yaml)
package when it is installed and falls back to a bundled minimal parser for the
subset below, so the CLI works from a bare checkout.

## layout.policy.yml

```yaml
version: 1
ignore:                       # global: excluded from the walk, so from every rule
  - '**/node_modules/**'
  - '**/.git/**'

rules:
  <rule-id>:
    enabled: true             # false ⇒ the rule produces no findings at all
    severity: fail            # fail | warn | info
    # …rule-specific fields
classification:
  regenerable: ['**/.venv/**']
  protected: ['**/U218*']
```

### Severity

| value | `overall` effect | meaning |
|---|---|---|
| `fail` | `overall: fail` | the tree contradicts a rule that was declared binding |
| `warn` | `overall: warn` | drift worth a decision, not necessarily wrong |
| `info` | no effect on `overall` | accepted, but reported |

`overall` is `fail` if any finding is `fail`, else `warn` if any is `warn`, else
`pass`. Each rule's `severity` overrides its default; a single finding can also be
raised to the rule's own severity by the rule itself.

### `top-level`

Which first-level entries are allowed to exist.

| field | type | default |
|---|---|---|
| `allow` | string[] | `[]` |
| `allowPatterns` | string[] (regex) | `[]` |
| `ignore` | string[] (glob) | `[]` |
| `archiveUnknown` | boolean | `false` |

A first-level entry passes when it is listed in `allow`, matches one of
`allowPatterns`, or matches `ignore`. Anything else is a finding.

The fix plan answers an unknown entry with `review` — "declare it, or move it by
hand" — and quotes what the entry actually holds (file count, bytes, whether a
checkout lives there). Moving a whole directory into `_archive/` only becomes an
action when the policy sets `archiveUnknown: true`. The default is the human
answer, because the cost of getting it wrong is somebody's live project.

### `backups`

Where a backup is allowed to live.

| field | type | default | meaning |
|---|---|---|---|
| `allowedRoots` | string[] | `['_archive']` | path prefixes that may contain backups |
| `allowedNamePattern` | string (regex) | — | the entry directly under an allowed root must match, e.g. `^[0-9]{8}_[a-z0-9_-]+$` |
| `forbidNames` | string[] (glob) | `['_backup', '_rescue_*', '*.bak.*', 'backup_*']` | names that are never a valid backup location outside the allowed roots |
| `legacySymlinks` | `allow` \| `warn` \| `fail` | `warn` | a symlink with a forbidden name that resolves **into** an allowed root is a legacy pointer, not a copy |
| `ignore` | string[] (glob) | `[]` | paths exempt from this rule, e.g. a vendored tree that ships a `backup_rules.xml` |

A directory named `_backup` that is a symlink into `_archive/` therefore reports
`warn` by default: the copy already lives in the right place, only the pointer is
old. A real directory of backups there is `fail`.

### `duplicates`

Content equality.

| field | type | default |
|---|---|---|
| `minBytes` | integer | `104857600` |
| `maxCopies` | integer | `1` |
| `keep` | `oldest` \| `newest` \| `shortest` | `oldest` |
| `maxHashBytes` | integer | `8589934592` |
| `ignore` | string[] (glob) | `[]` |

Files are grouped by exact size first; only groups with at least two members at or
above `minBytes` are hashed. Hashing is two stage: a 64 KiB head-and-tail signature
over every candidate, then a streamed SHA-256 — but only for the groups whose
signature collided, and only while `maxHashBytes` lasts. In this workspace the archive
*is* the source of truth, so the keep policy defaults to the **oldest** copy.

A group that did not get stage two keeps its signature and is reported with
`verifiedBy: signature`; it is never auto-removable. `maxHashBytes` is a per-run
budget rather than a per-file limit, so a group either gets proven end to end or
not at all — mixing the two inside one finding would split identical files into two
half-groups.

### `families`

Several revisions of one artifact.

| field | type | default |
|---|---|---|
| `groups` | object[] | `[]` |
| `groups[].match` | glob | — |
| `groups[].maxPer` | integer | `2` |
| `groups[].groupBy` | `dir` | `dir` |
| `groups[].allowDelete` | boolean | `false` |
| `ignore` | string[] (glob) | `[]` | paths exempt from this rule; upstream test fixtures that ship several tiny ISOs belong here |

Files matching `match` are clustered per directory; more than `maxPer` in one
cluster is a finding. The shipped policy allows two ISOs per image directory,
because an original and one rebuild is a legitimate pair.

**`allowDelete` is off by default, on purpose.** A `match` of `**/*.md` in a
`docs/` directory describes eleven documents, not eleven revisions of one document, and
the earlier version turned that into ten `rm -f` lines — a fix plan that leads
someone toward deleting hand-written prose. Without `allowDelete` the rule reports
the count and asks a human which ones are superseded; with it, the plan removes only
what is over budget, honouring `maxPer` (two means two, not one).

### `large-files`

Registration.

| field | type | default |
|---|---|---|
| `minBytes` | integer | `1073741824` |
| `registry` | string | `layout.registry.yml` |

Every file at or above `minBytes` must be covered by a registry entry (exact
relative path or glob). Unregistered is a finding; a registry entry whose file is
gone is also a finding, so the registry cannot rot silently.

### `docs`

Documentation against disk.

| field | type | default |
|---|---|---|
| `file` | string | `README.md` |
| `ignore` | string[] (glob) | `[]` | names exempted on both sides of the comparison |

The governor reads backticked tokens of the form `` `name/` `` — a single path
segment ending in a slash — as the set of top-level entries the document claims.
A backticked **relative path** counts too, when the whole path exists on disk:
`` `docs/policy.md` `` documents the `docs` directory. Requiring the full path to
exist is what keeps the rule from crediting a head it cannot verify — `` `writer/books/x` ``
inside a `writings/` row must not certify an unrelated `writer/` at the root.
Fenced code blocks are removed first: a rename table such as

```
quill/   -> writings/writer
```

is history, not a claim about the current root. A retired name that appears in
prose outside a fence has to be listed in `ignore`; the vocabulary of retired
names is a policy decision, not something a parser should guess.
A claim with no directory on disk is `fail`; a first-level directory the document
never claims is `warn`. A missing document is one `warn`, not a crash.

### `empty-dirs`

Directories that hold nothing.

| field | type | default |
|---|---|---|
| `ignore` | string[] (glob) | `[]` |

The count comes from the `readdir` the walker already performed, so the rule costs no
extra stat. A directory is empty only when that count is zero: ignored children
(`node_modules`, a skipped policy file) still count as content, and a directory the
walk never opened carries `null`, never `0`. Regenerable trees are exempt — a
regenerated `.venv` with three empty cache slots is a build artifact, not a defect.

The fix plan offers `rmdir`, which fails rather than deletes when the directory is
no longer empty. Automatic application is not offered for this rule.

### `name-collisions`

One name, many homes.

| field | type | default |
|---|---|---|
| `minOccurrences` | integer | `3` |
| `ignoreNames` | string[] | `[]` |
| `ignore` | string[] (glob) | `[]` |

A basename used by at least `minOccurrences` directories is reported with the count,
the parents that hold it, and how many of those copies are empty. The rule does not
guess which copy is canonical: every action it produces is `review`. No name is
exempt by default — a policy exempts a vendored subtree by path, which is a decision
about that tree rather than about every tree that happens to use the name.

### `protected`

The irreplaceable things.

| field | type | default |
|---|---|---|
| `patterns` | string[] (glob) | `[]` |

Each pattern must match at least one existing path. A pattern that matches nothing
means the only copy is gone, so it is reported at the rule's severity
(`warn` by default). Protected paths are also excluded from every destructive
action in the fix plan, always, regardless of this rule's state.

### `classification`

Not rules — labels that drive the panel's space composition and the fix plan's
risk column.

```yaml
classification:
  regenerable: ['**/.venv/**', '**/node_modules/**', '**/_scratch/**']
  protected: ['**/U218*']
```

A path that matches `regenerable` is a rebuildable environment or scratch output.
`protected` is the opposite. Everything else inside the tree is `canonical`;
paths under an `allowedRoots` entry are `backup`. The panel colours the four
classes and the CLI prints their byte totals, so "what is actually using the disk"
has one answer.

## autofix

The one block that lets the governor act instead of report. Off unless a policy
turns it on, and narrow by construction.

```yaml
autofix:
  enabled: true
  dryRun: false            # true keeps the plan a proposal
  kinds: [move-to-archive] # the only kind that can ever be applied
  rules: [backups]         # the only findings that can be acted on
  maxPerRun: 20
```

| field | default | meaning |
|---|---|---|
| `enabled` | `false` | nothing is applied unless this is `true` |
| `dryRun` | `true` | when true, the plan is computed and reported but nothing moves |
| `kinds` | `[move-to-archive]` | filtered to that value; `delete`, `edit-doc` and `register` are never automatic |
| `rules` | `[backups]` | only findings from these rules are eligible |
| `maxPerRun` | `20` | bound on one pass |

`rules` exists because "reversible" is not the same as "correct". The `top-level`
rule flags any first-level name the policy does not list, and a directory someone
created five minutes ago is exactly that — archiving it automatically would be data
loss dressed up as tidiness. Only a finding that says *this backup is in the wrong
place* is safe to act on unattended.

Each pass moves with `rename(2)` (which refuses to clobber an existing name), skips
every path the policy marks protected, skips anything already inside the archive
root, and leaves two files beside the moves:

- `_archive/<YYYYMMDD>_layout-governor/moves.jsonl` — one line per move;
- `_archive/<YYYYMMDD>_layout-governor/undo.sh` — the exact reverse, one `mv -n` per move.

## layout.registry.yml

```yaml
version: 1
entries:
  - path: mining/worker/cs2-gpupv/vm/win11.vhdx
    bytes: 31138512896
    purpose: Windows GPU-PV guest disk
    externalizable: false
    protected: false
    note: the VM must be stopped before this file can move
```

| field | required | meaning |
|---|---|---|
| `path` | yes | path relative to the audited root, or a glob |
| `bytes` | no | recorded size; a mismatch is reported as drift |
| `purpose` | yes | why this file is allowed to exist here |
| `externalizable` | no | `true` when it may move to another volume behind a symlink |
| `protected` | no | `true` when there is no second copy anywhere |
| `note` | no | operational caveat for whoever moves it |

Registering a file is not permission to delete it. It is a statement that someone
knows what it is for.

## Existence is not a git question

`.gitignore` is never read as a boundary. Git answers "should this be committed";
an audit answers "does this exist, and what is inside it". The day this workspace
became one repository — `_archive/**`, `_references/**`, `**/*.mp4`, `**/*.vhd(x)`,
`**/*.iso`, `**/*.wim` in its `.gitignore` — feeding that file to the walker made
the audit report `_archive/` as missing, recording directories as empty, and the
largest files as absent. Those three conclusions read as "delete it" and "leave it
alone" to whoever is reading.

Two separate mechanisms replace it, and they are policy decisions, not VCS ones:

| field | meaning |
|---|---|
| `ignore` (top of the policy) | **not part of the world**: the path is not recorded, so no rule may speak about it either way |
| `classification.regenerable` | **exists, interior not audited** when the scan is bounded: one stub entry is recorded (`descended: false`) and never opened |

A directory is empty only when `readdir` returned zero names. A directory whose
children are all excluded is reported as `info` — "holds only excluded entries" —
and never as a deletion candidate. A rule that uses absence as its alarm
(`protected`, `large-files`'s stale branch) stays silent, or downgrades to
"could not be verified", whenever any subtree was not opened (pruned, unreadable,
or cut off by a bound).

### Bounds

| flag | effect |
|---|---|
| `--limit N` | stop after N entries (`stats.truncated`, `truncatedReason: entries`) |
| `--depth N` | stop descending at level N (default 32; `truncatedReason: depth`) |
| `--fast` | record regenerable subtrees as single stub entries instead of walking inside them |

Every rule line in the report carries `TRUNCATED (<reason>)`, because "0 findings"
from a scan that stopped early is a statement about the slice, not the tree.

## Concurrency

`walkConcurrency` (row config, default `16`) bounds the directory walk and the
hashing pool. On a local SSD the walk is CPU-bound and the knob barely matters; on
a 9p/DrvFs mount every `lstat` is a round-trip and the same 100k-file tree takes
355 s serially versus 35 s at 16. `hashConcurrency` overrides the hashing pool
alone when the two need to differ.
