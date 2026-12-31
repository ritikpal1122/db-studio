import type { SchemaColumn, TableInfo } from '@db-studio/engine';

/** One table pointing to another. `likely` means the database doesn't say so, but the column's name and type do. */
export interface Link { from: string; to: string; columns: { from: string; to: string }[]; likely: boolean }
export interface Spot { id: string; x: number; y: number; w: number }
export interface Picture { spots: Spot[]; width: number; height: number }
export const HIGH = 30;

const idOf = (schema: string, name: string) => JSON.stringify([schema, name]);
export const tableId = (t: { schema: string; name: string }) => idOf(t.schema, t.name);
export const tableOf = (id: string) => { const [schema, name] = JSON.parse(id) as [string, string]; return { schema, name }; };
export const nameOf = (id: string) => tableOf(id).name;

const plain = (type: string) => type.toLowerCase().replace(/\(.*?\)|unsigned|zerofill/g, '').trim();
/** "order_item", "order_items" and "OrderItems" are the same thing. */
const root = (name: string) => name.toLowerCase().replace(/_/g, '').replace(/ies$/, 'y').replace(/(ss|sh|ch|x)es$/, '$1').replace(/([^s])s$/, '$1');

export function findLinks(tables: TableInfo[], columns: SchemaColumn[]): Link[] {
  const known = new Set(tables.filter((t) => t.kind === 'table').map(tableId));
  const links = new Map<string, Link>();
  const add = (from: string, to: string, column: string, target: string, likely: boolean) => {
    const key = `${from}${to}${likely}`;
    const l = links.get(key) ?? { from, to, columns: [], likely };
    if (!l.columns.some((c) => c.from === column && c.to === target)) l.columns.push({ from: column, to: target });
    links.set(key, l);
  };
  const keys = new Map<string, SchemaColumn[]>();
  for (const c of columns) if (c.primaryKey) { const id = idOf(c.schema, c.table); keys.set(id, [...(keys.get(id) ?? []), c]); }
  const byRoot = new Map<string, string[]>();
  for (const id of known) { const t = tableOf(id); const r = idOf(t.schema, root(t.name)); byRoot.set(r, [...(byRoot.get(r) ?? []), id]); }
  for (const c of columns) {
    const from = idOf(c.schema, c.table);
    if (!known.has(from)) continue;
    if (c.toTable) { const to = idOf(c.toSchema ?? c.schema, c.toTable); if (known.has(to)) add(from, to, c.name, c.toColumn ?? '', false); continue; }
    const base = /^(.+?)(?:_id|I[dD])$/.exec(c.name)?.[1];
    const found = base ? byRoot.get(idOf(c.schema, root(base))) : undefined;
    // Two tables with nearly the same name would be a coin toss.
    if (found?.length !== 1 || found[0] === from) continue;
    const key = keys.get(found[0]!);
    if (key?.length === 1 && plain(key[0]!.type) === plain(c.type)) add(from, found[0]!, c.name, key[0]!.name, true);
  }
  return [...links.values()];
}

/** The table with the most links, as a place to start. */
export function busiest(links: Link[]): string | null {
  const n = new Map<string, number>();
  for (const l of links) for (const id of [l.from, l.to]) n.set(id, (n.get(id) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}

const wide = (id: string) => Math.min(250, 34 + 7.8 * nameOf(id).length);

/** Places every linked table, group by group, so that linked ones are near each other and none overlap. */
export function arrange(links: Link[]): Picture {
  const near = new Map<string, Set<string>>();
  for (const l of links) if (l.from !== l.to) for (const [a, b] of [[l.from, l.to], [l.to, l.from]] as const) near.set(a, (near.get(a) ?? new Set()).add(b));
  const left = new Set([...near.keys()].sort((a, b) => near.get(b)!.size - near.get(a)!.size || a.localeCompare(b)));
  const groups: Picture[] = [];
  for (const first of left) {
    const ids = [first];
    left.delete(first);
    for (const id of ids) for (const other of near.get(id)!) if (left.delete(other)) ids.push(other);
    groups.push(group(ids, near));
  }
  groups.sort((a, b) => b.spots.length - a.spots.length);
  const GAP = 60;
  const row = Math.max(groups[0]?.width ?? 0, Math.sqrt(groups.reduce((n, g) => n + (g.width + GAP) * (g.height + GAP), 0) * 1.5));
  const spots: Spot[] = [];
  let x = 0, y = 0, tall = 0, width = 0;
  for (const g of groups) {
    if (x && x + g.width > row) { x = 0; y += tall + GAP; tall = 0; }
    for (const s of g.spots) spots.push({ ...s, x: s.x + x, y: s.y + y });
    x += g.width + GAP;
    tall = Math.max(tall, g.height);
    width = Math.max(width, x - GAP);
  }
  return { spots, width, height: y + tall };
}

function group(ids: string[], near: Map<string, Set<string>>): Picture {
  // Boxes are much wider than high, so distances are measured with the height stretched.
  const FLAT = 0.42, IDEAL = 105;
  const p = ids.map((id, i) => ({ id, w: wide(id), x: Math.cos(i * 2.4) * 90 * Math.sqrt(i), y: Math.sin(i * 2.4) * 90 * Math.sqrt(i) }));
  const at = new Map(ids.map((id, i) => [id, i]));
  const pairs = ids.flatMap((id, i) => [...near.get(id)!].map((o) => [i, at.get(o)!] as const).filter(([a, b]) => a < b));
  for (let turn = 0; turn < 260; turn++) {
    const move = p.map(() => [0, 0] as [number, number]);
    const push = (a: number, b: number, f: (d: number) => number) => {
      const dx = p[a]!.x - p[b]!.x, dy = p[a]!.y - p[b]!.y, d = Math.max(1, Math.hypot(dx, dy)), s = f(d) / d;
      move[a]![0] += dx * s; move[a]![1] += dy * s; move[b]![0] -= dx * s; move[b]![1] -= dy * s;
    };
    for (let a = 0; a < p.length; a++) for (let b = a + 1; b < p.length; b++) push(a, b, (d) => (IDEAL * IDEAL) / d);
    for (const [a, b] of pairs) push(a, b, (d) => -(d * d) / IDEAL);
    // Pulls loose ends in, so long chains don't make the whole picture tiny.
    p.forEach((s, i) => { const d = Math.hypot(s.x, s.y); move[i]![0] -= (s.x * d) / 900; move[i]![1] -= (s.y * d) / 900; });
    const most = 120 * (1 - turn / 260) + 1;
    p.forEach((s, i) => { const [mx, my] = move[i]!, d = Math.max(1, Math.hypot(mx, my)), k = Math.min(d, most) / d; s.x += mx * k; s.y += my * k; });
  }
  for (const s of p) s.y *= FLAT;
  for (let turn = 0, hit = true; hit && turn < 400; turn++) {
    hit = false;
    for (let a = 0; a < p.length; a++) for (let b = a + 1; b < p.length; b++) {
      const [s, o] = [p[a]!, p[b]!];
      const x = (s.w + o.w) / 2 + 22 - Math.abs(s.x - o.x), y = HIGH + 22 - Math.abs(s.y - o.y);
      if (x <= 0 || y <= 0) continue;
      hit = true;
      if (y <= x) { const m = (y / 2 + 0.5) * (s.y < o.y ? -1 : 1); s.y += m; o.y -= m; } else { const m = (x / 2 + 0.5) * (s.x < o.x ? -1 : 1); s.x += m; o.x -= m; }
    }
  }
  const x0 = Math.min(...p.map((s) => s.x - s.w / 2)), y0 = Math.min(...p.map((s) => s.y - HIGH / 2));
  // x and y are the middle of a box.
  const spots = p.map((s) => ({ ...s, x: s.x - x0, y: s.y - y0 }));
  return { spots, width: Math.max(...spots.map((s) => s.x + s.w / 2)), height: Math.max(...spots.map((s) => s.y + HIGH / 2)) };
}
