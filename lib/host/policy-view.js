/**
 * The gate's view of the policy: always current, never re-read for nothing.
 *
 * The defect this module replaces was architectural, not cosmetic. The gate used
 * to read `layout.policy.yml` once at activation and answer every later tool call
 * from that snapshot; the audit, meanwhile, re-read the file on every run. Two
 * halves of one plugin therefore disagreed about the workspace: the report said
 * the new `archive` entry was declared, the gate denied creating it, and the
 * denial told the author to add it to a list it had already added it to. A policy
 * file whose edits do not take effect is not a configuration, it is decoration.
 *
 * The fix is a per-call lookup guarded by a cheap signature. `mtime + size` costs
 * one `stat` and catches every edit that matters; the file is parsed only when
 * that signature moved, so a hot loop of tool calls still reads the disk once.
 */

import {
  findPolicySync,
  loadPolicySync,
  isPlainObject,
  policySignature,
} from '../engine/policy.js';

/**
 * Create a policy view bound to one workspace.
 *
 * @param {object} options
 * @param {string} [options.explicitPath] Caller-configured policy path, if any.
 * @returns {{
 *   read: (root: string) => { doc: object, path: string, present: boolean, state: string },
 *   forget: () => void,
 * }}
 */
export function createPolicyView(options = {}) {
  const explicitPath = typeof options.explicitPath === 'string' ? options.explicitPath : undefined;
  /** @type {{ path: string, signature: string|null, doc: object, present: boolean, state: string }|null} */
  let cache = null;

  /**
   * Current policy document for a workspace root.
   *
   * Never throws: a gate that cannot read its policy must allow the write, so a
   * parse failure is reported as `state: 'unreadable'` with an empty document,
   * and {@link guardSettings} turns that into "gate disabled" rather than
   * "gate with no vocabulary".
   *
   * @param {string} root Workspace root to resolve the policy for.
   * @returns {{ doc: object, path: string, present: boolean, state: string }}
   */
  function read(root) {
    const located = findPolicySync({
      root,
      ...(explicitPath !== undefined ? { explicitPath } : {}),
    });
    if (located.present !== true) {
      cache = null;
      return { doc: {}, path: located.path, present: false, state: 'absent' };
    }
    const signature = policySignature(located.path);
    if (cache !== null && cache.path === located.path && cache.signature === signature) {
      return { doc: cache.doc, path: cache.path, present: cache.present, state: cache.state };
    }
    try {
      const policy = loadPolicySync({ policyPath: located.path });
      if (!isPlainObject(policy.doc)) {
        cache = { path: located.path, signature, doc: {}, present: true, state: 'unreadable' };
        return { doc: {}, path: cache.path, present: true, state: cache.state };
      }
      cache = { path: located.path, signature, doc: policy.doc, present: true, state: 'current' };
      return { doc: cache.doc, path: cache.path, present: true, state: cache.state };
    } catch {
      // A broken edit must not freeze the workspace behind a stale allow list.
      cache = { path: located.path, signature, doc: {}, present: true, state: 'unreadable' };
      return { doc: {}, path: cache.path, present: true, state: cache.state };
    }
  }

  return {
    read,
    /** Drop the cached parse; used when the plugin reloads its own generation. */
    forget() {
      cache = null;
    },
  };
}
