// Remote (agent-side) path helpers. The agent is Windows (drive letters, backslash) or POSIX; we infer from the path.

export function remoteSep(p: string): string { return (p.includes('\\') || /^[A-Za-z]:/.test(p)) ? '\\' : '/'; }

export function rjoin(base: string, name: string): string {
  if (!base) return /^[A-Za-z]:$/.test(name) ? name + '\\' : name; // '' = Windows drive list
  const s = remoteSep(base);
  return base.endsWith(s) ? base + name : base + s + name;
}

export function rdirname(p: string): string {
  const s = remoteSep(p);
  let q = p.length > 1 && p.endsWith(s) && !/^[A-Za-z]:\\$/.test(p) ? p.slice(0, -1) : p;
  const i = q.lastIndexOf(s);
  if (i < 0) return '';
  if (i === 0) return s;
  if (i === 2 && q[1] === ':') return q.slice(0, 3);
  return q.slice(0, i);
}

export function rbasename(p: string): string {
  const s = remoteSep(p);
  const q = p.length > 1 && p.endsWith(s) ? p.slice(0, -1) : p;
  return q.slice(q.lastIndexOf(s) + 1);
}

/** A single path component that is safe to send to / create from a remote or local listing. */
export function validName(n: unknown): n is string {
  return typeof n === 'string' && n.length > 0 && n !== '.' && n !== '..' && !/[\/\\\0]/.test(n);
}

/** "name.ext" -> "name (1).ext" */
export function numberedName(name: string, n: number): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? `${name.slice(0, i)} (${n})${name.slice(i)}` : `${name} (${n})`;
}
