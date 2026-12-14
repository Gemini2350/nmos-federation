/**
 * Natural grouping (AMWA BCP-002-01) for the ports of a federation device.
 *
 * A controller groups senders and receivers that belong together by the tag
 * `urn:x-nmos:tag:grouphint/v1.0`, whose value is `<group>:<role>[:<scope>]`.
 *
 * Where a port's group comes from, in order:
 *  1. a group the operator typed for it;
 *  2. the name of its node — the virtual device. Every port has a group, and by default
 *     they all share this one.
 *
 * The original's own group is NOT taken over. It was, and a device holding copies of
 * several originals then published a mix: two senders in their original's "IP OUT 0",
 * twenty-six without any hint. A controller showed that as the same device twice.
 *
 * The exception is a device copied 1:1: it is its original on the other side, so the
 * original's ports keep the original's hint as it is — group, role and scope, and no
 * hint where the original has none. A group or role the operator typed still wins.
 *
 * And its role:
 *  1. a role the operator typed;
 *  2. for a copy, the original's role ("Video 1");
 *  3. in the node's group the port's name; in a group the operator typed, derived from
 *     the format ("Video 1", "Audio 2").
 * A role has to be unique in its group, so two ports of the node's group that would
 * share one — the "Video" of two original devices — take their names instead.
 */

export const GROUPHINT = 'urn:x-nmos:tag:grouphint/v1.0';

export interface GroupHint {
  group: string;
  role: string;
  /** "device" (the default) or "node". */
  scope?: string;
}

export function parseGroupHint(value: string | null | undefined): GroupHint | null {
  if (!value) return null;
  const parts = value.split(':');
  if (parts.length < 2) return null;
  let scope: string | undefined;
  if (parts.length >= 3 && (parts[parts.length - 1] === 'device' || parts[parts.length - 1] === 'node')) {
    scope = parts.pop();
  }
  const role = parts.pop()!.trim();
  const group = parts.join(':').trim();
  if (!group || !role) return null;
  return { group, role, ...(scope ? { scope } : {}) };
}

export function formatGroupHint(h: GroupHint): string {
  return `${h.group}:${h.role}${h.scope ? `:${h.scope}` : ''}`;
}

export interface Port {
  /** The channel key: a virtual receiver's id, or `mirror-<id>` for a sender copy. */
  key: string;
  format: 'video' | 'audio' | 'data';
  /** The port's name, which is its role in the node's group when nothing else is. */
  label?: string;
  /** Group the operator set; empty = the node's. */
  group?: string;
  /** Role the operator set; empty = the original's, the port's name, or derived from the format. */
  role?: string;
  /**
   * For a copy: the original's hint. Only its role is used — unless the port is `kept`,
   * a port of the original its device is a 1:1 copy of: then the hint is taken as it is.
   */
  origin?: { hint: string | null | undefined; deviceId: string; deviceLabel?: string | null; kept?: boolean };
}

const ROLE: Record<Port['format'], string> = { video: 'Video', audio: 'Audio', data: 'Data' };

/** A colon separates group, role and scope, so a name carrying one would be cut there. */
const plain = (s: string | null | undefined): string => (s ?? '').replace(/\s*:\s*/g, ' - ').trim();

/**
 * Effective hint per port key, for the ports of ONE federation device, in their order.
 * `nodeGroup` is the name of the node they belong to; without one, only ports the
 * operator grouped get a hint.
 */
export function groupHints(ports: Port[], nodeGroup?: string): Map<string, GroupHint> {
  const out = new Map<string, GroupHint>();
  const shared = plain(nodeGroup);

  const pendingRole: Port[] = [];
  /** Ports of the node's group whose role is not the operator's, by that role. */
  const byRole = new Map<string, Port[]>();
  for (const p of ports) {
    const own = p.group?.trim();
    const ownRole = p.role?.trim();
    const inherited = parseGroupHint(p.origin?.hint);
    if (own) {
      if (ownRole) out.set(p.key, { group: own, role: ownRole });
      else if (inherited) out.set(p.key, { group: own, role: inherited.role });
      else pendingRole.push(p);
      continue;
    }
    if (p.origin?.kept) {
      // 1:1: what the original says, and nothing where it says nothing.
      if (inherited) out.set(p.key, { ...inherited, ...(ownRole ? { role: ownRole } : {}) });
      continue;
    }
    if (!shared) continue;
    if (ownRole) {
      out.set(p.key, { group: shared, role: ownRole });
      continue;
    }
    const role = plain(inherited?.role) || plain(p.label);
    if (!role) {
      pendingRole.push({ ...p, group: shared });
      continue;
    }
    out.set(p.key, { group: shared, role });
    byRole.set(role, [...(byRole.get(role) ?? []), p]);
  }

  // The same role twice in the node's group: the names tell them apart. Two ports that
  // are even named alike keep the first as it is and number the rest.
  const shares = new Set([...byRole.values()].filter((same) => same.length > 1).flat().map((p) => p.key));
  const taken = new Set(ports.filter((p) => !shares.has(p.key) && out.get(p.key)?.group === shared).map((p) => out.get(p.key)!.role));
  for (const [role, same] of byRole) {
    if (same.length < 2) continue;
    for (const p of same) {
      const name = plain(p.label) || role;
      let unique = name;
      for (let n = 2; taken.has(unique); n++) unique = `${name} ${n}`;
      taken.add(unique);
      out.set(p.key, { group: shared, role: unique });
    }
  }

  // No role to take from anywhere: number them per format, in port order.
  const counters = new Map<string, number>();
  for (const p of pendingRole) {
    const group = p.group!.trim();
    const n = (counters.get(`${group}|${p.format}`) ?? 0) + 1;
    counters.set(`${group}|${p.format}`, n);
    out.set(p.key, { group, role: `${ROLE[p.format]} ${n}` });
  }
  return out;
}

/** The `tags` object for a resource with this hint. */
export function grouphintTags(hint: GroupHint | undefined): Record<string, string[]> {
  return hint ? { [GROUPHINT]: [formatGroupHint(hint)] } : {};
}
