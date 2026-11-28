# The panel: which slot, and why the sidebar ate itself

## The rule

`sidebar.panellist` is a list of **icons**, not a place for a panel body. The sidebar
owns that row and takes only the label from the registration metadata:

> Global panel icons. Each list id addresses the matching main panel; the sidebar
> owns the button and resolves its label from list metadata.
> — `@deepseek-ai/dsh-client-ui-sidebar`, `contract/slots.d.ts`

The body goes in the `main` slot, and the two registrations must agree on identity:

```js
ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: NS, locale: NS }, PanelBody));
ctx.slots.inject('sidebar.panellist', () =>
  ctx.slots.register({ name: 'sidebar.panellist', id: NS, order: 40, label: () => t('panel.icon'), locale: NS },
                     PanelIcon));
```

Registering the report into `sidebar.panellist` rendered a full findings list inline in
the left column and pushed the session list off screen. The panel looked "broken";
it was in the wrong slot.

## Three rules for the body

1. **State the goal.** The first line is what this panel is for, in one sentence.
2. **Never clip.** Every flex child that carries text sets `minWidth: 0` (a flex item
   defaults to `min-width: auto` and refuses to shrink, so long titles and glob tokens
   like `**/7705047215923976320*` overflow and get cut), and body text uses
   `overflowWrap: anywhere`.
3. **Poll only while mounted, quietly.** 60 s, no busy state for background refreshes,
   and no state replacement when the report's `generatedAt` is unchanged. Mounting
   tells the Host a panel is open; unmounting tells it to stop scanning.

## The agent sees it too

The Host registers one system-prompt section through the `systemPrompt` service — the
same mechanism `dsh-context` uses for its prefix/suffix:

```js
ctx.inject(['systemPrompt'], (scoped) => {
  scoped.systemPrompt.section({ name: 'layout-governor:workspace-map', order, text: statusLine, interpolate: false });
});
```

`statusLine()` returns the verdict, counters, entry count and bytes of the **same**
report the panel renders; with a bounded scan it says so and points at `layout_audit`.
A panel and a model that describe the same tree differently is the failure this section
exists to prevent.

## What the panel asks for, and how it shows a slow scan

There are two questions and one panel must not confuse them:

| `POST /api/layout-governor/report` | cost | when |
|---|---|---|
| `{ mode: 'status' }` (default) | ~0.3 s | painting the panel on open: 2,500 entries, depth 3, two stats in flight, regenerable subtrees pruned |
| `{ mode: 'full' }` | ~3 min on this workspace | only when somebody clicks **Full scan** deliberately |

A full audit of this tree is 171,005 entries and 21,070 directories on a DrvFs mount:
every file needs one `lstat` (measured 0.30 ms at 16 in flight), which is ~45 s of
pure syscall time before the rest of the walk and the rules. It is not an algorithm
that can be made clever; it is 166k round-trips.

So the panel never opens with one. It answers `status` first, and a full scan shows
live progress instead of a spinner:

- `POST /api/layout-governor/progress` returns the live record
  (`entries`, `files`, `bytes`, `dirs`, `elapsedMs`, `ruleId`, `ruleIndex`, `ruleTotal`)
  and does no work at all, which is what makes a 400 ms poll free.
- The engine emits `onProgress` events at most every 100 ms during the walk and around
  every rule; the host copies them into one mutable record.
- The bar is **determinate only against an untruncated previous report**. A bounded
  status report is not a denominator: its 700 entries would peg the bar at 100 % in the
  first second. Without a denominator the bar is a thin stripe that still prints the
  live counters, the rate and the running rule.
