// Nested JSON in, flat tables out, with keys between them.
// No imports, so the same file runs in Node and in a browser.

export type Type = 'integer' | 'real' | 'boolean' | 'date' | 'timestamp' | 'text';
export type Cell = string | number | bigint | boolean | null;
export type Span = [start: number, end: number];
export type Dialect = 'sqlite' | 'fabric';

export interface Column {
  name: string;
  type: Type;
  nullable: boolean;
  role: 'key' | 'parent' | 'position' | 'data';
  path: string[]; // where the value sits inside the record; empty when the record is itself a plain value
}

export interface Table {
  name: string;
  label: string; // where it came from, for people: lines[].discounts[]
  parent: string | null;
  at: string[]; // where the array sits inside the parent's record
  columns: Column[];
  rows: Cell[][];
  from: (Span | null)[][]; // the piece of the text behind each cell; null where the field was missing
}

export interface Warning {
  kind: 'mixed types' | 'mixed shapes' | 'number kept as text' | 'time kept as text' | 'renamed' | 'repeated key' | 'always null' | 'always empty';
  path: string;
  message: string;
}

export interface Result { tables: Table[]; warnings: Warning[] }

// What one plain value looks like by itself. A column's type is settled from all of them together.
type Looks = 'integer' | 'big integer' | 'huge number' | 'real' | 'boolean' | 'date' | 'timestamp' | 'UTC timestamp' | 'timestamp with an offset' | 'text';

export type Node =
  | { kind: 'object'; span: Span; fields: Map<string, Node>; repeated: string[] }
  | { kind: 'array'; span: Span; items: Node[] }
  | { kind: 'null'; span: Span }
  | { kind: 'value'; span: Span; looks: Looks; cell: Cell; text: string };

export class JsonError extends Error {
  line: number;
  column: number;
  problem: string;
  constructor(text: string, at: number, problem: string) {
    const before = text.slice(0, at).split('\n');
    const line = before.length, column = before[before.length - 1].length + 1;
    super(`line ${line}, column ${column}: ${problem}`);
    this.name = 'JsonError';
    this.line = line;
    this.column = column;
    this.problem = problem;
  }
}

const MAX_DEPTH = 200;

// JSON.parse would be shorter, but it rounds long integers, its errors have no line number in
// some browsers, and it cannot say where in the text a value came from.
// Returns every value in the text: one for a JSON document, one per line for JSON Lines.
export function parse(text: string): Node[] {
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0, depth = 0;

  const fail = (problem: string, where = at): never => { throw new JsonError(text, where, problem); };
  const skip = () => {
    const from = at;
    while (text[at] === ' ' || text[at] === '\n' || text[at] === '\r' || text[at] === '\t') at++;
    return text.slice(from, at);
  };
  const match = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(text)?.[0] ?? null;
    if (found !== null) at += found.length;
    return found;
  };

  const string = (): string => {
    const from = at++;
    while (text[at] !== '"') {
      if (at >= text.length || text[at] === '\n') fail('this string is never closed', from);
      if (text[at] < ' ') fail('a control character inside a string has to be escaped');
      if (text[at] !== '\\') at++;
      else if (match(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/y) === null) fail('not an escape that JSON knows');
    }
    at++;
    return JSON.parse(text.slice(from, at));
  };

  const value = (): Node => {
    const from = at, c = text[at];
    if (c === '{' || c === '[') {
      if (++depth > MAX_DEPTH) fail(`nested more than ${MAX_DEPTH} deep`);
      at++;
      const node = c === '{' ? object(from) : array(from);
      depth--;
      return node;
    }
    if (c === '"') {
      const s = string();
      return { kind: 'value', span: [from, at], looks: looksLike(s), cell: s, text: s };
    }
    const number = match(/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y);
    if (number !== null) return { kind: 'value', span: [from, at], ...readNumber(number), text: number };
    const word = match(/[A-Za-z]+/y);
    if (word === 'null') return { kind: 'null', span: [from, at] };
    if (word === 'true' || word === 'false') return { kind: 'value', span: [from, at], looks: 'boolean', cell: word === 'true', text: word };
    at = from;
    if (word) fail(`"${word}" is not a JSON value`);
    if (c === "'") fail('JSON strings need double quotes');
    return fail(c === undefined ? 'the text ends where a value should be' : `expected a value, found ${c}`);
  };

  const object = (from: number): Node => {
    const fields = new Map<string, Node>(), repeated: string[] = [];
    skip();
    while (text[at] !== '}') {
      if (at >= text.length) fail('this object is never closed', from);
      if (text[at] !== '"') fail('expected a name in double quotes');
      const name = string();
      skip();
      if (text[at] !== ':') fail('expected a colon after the name');
      at++;
      skip();
      if (fields.has(name)) repeated.push(name);
      fields.set(name, value());
      more('}', from, 'object');
    }
    at++;
    return { kind: 'object', span: [from, at], fields, repeated };
  };

  const array = (from: number): Node => {
    const items: Node[] = [];
    skip();
    while (text[at] !== ']') {
      if (at >= text.length) fail('this array is never closed', from);
      items.push(value());
      more(']', from, 'array');
    }
    at++;
    return { kind: 'array', span: [from, at], items };
  };

  // After an item: a comma and another one, or the closing bracket.
  const more = (close: string, from: number, what: string) => {
    skip();
    if (text[at] === close) return;
    if (at >= text.length) fail(`this ${what} is never closed`, from);
    if (text[at] !== ',') fail(`expected a comma or ${close}`);
    const comma = at++;
    skip();
    if (text[at] === close) fail('a comma with nothing after it', comma);
  };

  skip();
  if (at >= text.length) fail('there is no JSON here');
  const values: Node[] = [];
  let gap = '\n';
  while (at < text.length) {
    if (!gap.includes('\n')) fail('the JSON has already ended before this');
    values.push(value());
    gap = skip();
  }
  return values;
}

function readNumber(raw: string): { looks: Looks; cell: Cell } {
  if (!/^-?\d+$/.test(raw)) return Number.isFinite(Number(raw)) ? { looks: 'real', cell: Number(raw) } : { looks: 'huge number', cell: raw };
  if (Number.isSafeInteger(Number(raw))) return { looks: 'integer', cell: Number(raw) };
  const big = BigInt(raw);
  return BigInt.asIntN(64, big) === big ? { looks: 'big integer', cell: big } : { looks: 'huge number', cell: raw };
}

function looksLike(s: string): Looks {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d):(\d\d)(?:\.\d{1,6})?(Z|[+-]\d\d:\d\d)?)?$/.exec(s);
  if (!m) return 'text';
  const [y, month, day, h, min, sec] = m.slice(1, 7).map(n => Number(n ?? 0));
  const days = new Date(Date.UTC(2000 + (y % 400), month, 0)).getUTCDate(); // Date.UTC reads years below 100 as 19xx
  if (y < 1 || month < 1 || month > 12 || day < 1 || day > days || h > 23 || min > 59 || sec > 59) return 'text';
  return m[4] === undefined ? 'date' : m[7] === undefined ? 'timestamp' : m[7] === 'Z' ? 'UTC timestamp' : 'timestamp with an offset';
}

// Everything seen at one place in the records, over all of them.
interface Field {
  path: string[]; label: string;
  looks: Map<Looks, number>; nulls: number; objects: number; arrays: number;
  fields: Map<string, Field>; item: Field | null;
  column: number; table: Table | null;
}

const newField = (path: string[], label: string): Field =>
  ({ path, label, looks: new Map(), nulls: 0, objects: 0, arrays: 0, fields: new Map(), item: null, column: -1, table: null });

export function toTables(text: string, name = 'records'): Result {
  const values = parse(text), tables: Table[] = [], warnings: Warning[] = [];
  const records = values.length === 1 && values[0].kind === 'array' ? values[0].items : values;
  const warn = (kind: Warning['kind'], path: string, message: string) => { warnings.push({ kind, path: path || '(record)', message }); };

  const repeated = new Map<string, number>();
  const survey = (node: Node, f: Field) => {
    if (node.kind === 'null') f.nulls++;
    else if (node.kind === 'value') f.looks.set(node.looks, (f.looks.get(node.looks) ?? 0) + 1);
    else if (node.kind === 'array') {
      f.arrays++;
      if (node.items.length) f.item ??= newField([], `${f.label}[]`);
      for (const item of node.items) survey(item, f.item!);
    } else {
      f.objects++;
      for (const [key, child] of node.fields) {
        let sub = f.fields.get(key);
        if (!sub) f.fields.set(key, sub = newField([...f.path, key], join(f.label, key)));
        survey(child, sub);
      }
      for (const key of node.repeated) repeated.set(join(f.label, key), (repeated.get(join(f.label, key)) ?? 0) + 1);
    }
  };
  const root = newField([], '');
  for (const record of records) survey(record, root);
  for (const [path, n] of repeated) warn('repeated key', path, `is given again inside the same object, ${times(n)}. The last one is kept`);

  // Generated names are taken first, then whoever comes first in the data. SQL ignores case in names, so this does too.
  const claim = (taken: Set<string>, wanted: string, path: string, what: string) => {
    const base = safe(wanted);
    let got = base;
    for (let n = 2; taken.has(got.toLowerCase()); n++) got = `${base}_${n}`;
    taken.add(got.toLowerCase());
    if (got !== base) warn('renamed', path, `wants the ${what} name ${base}, which is taken, so it is ${got}`);
    return got;
  };

  const tableNames = new Set<string>();
  const layOut = (element: Field, wanted: string, parent: Table | null, at: string[]) => {
    const table: Table = { name: claim(tableNames, wanted, element.label, 'table'), label: element.label, parent: parent?.name ?? null, at, columns: [], rows: [], from: [] };
    tables.push(element.table = table);
    const taken = new Set<string>(), arrays: Field[] = [];
    const made = (role: Column['role'], name: string) => { taken.add(name.toLowerCase()); table.columns.push({ name, type: 'integer', nullable: false, role, path: [] }); };
    made('key', `${table.name}_key`);
    if (parent) { made('parent', parent.columns[0].name); made('position', 'position'); }

    const walk = (f: Field) => {
      const plain = [...f.looks.values()].reduce((a, b) => a + b, 0);
      const shapes = ([[f.objects, 'an object'], [f.arrays, 'an array'], [plain, 'a plain value']] as [number, string][]).filter(([n]) => n);
      if (shapes.length > 1) warn('mixed shapes', f.label, `is ${list(shapes.map(([n, what]) => `${what} ${times(n)}`))}. Each goes where it would have gone by itself`);
      if (plain || (f.nulls && !f.objects && !f.arrays)) {
        const name = claim(taken, f.path.length ? f.path.join('_') : 'value', f.label, 'column');
        f.column = table.columns.push({ name, type: settle(f, warn), nullable: false, role: 'data', path: f.path }) - 1;
      } else if (f.path.length && !f.fields.size && !f.item) {
        warn('always empty', f.label, `is never anything but ${f.objects ? '{}' : '[]'}, so there is nothing to make a column from`);
      }
      if (f.item) arrays.push(f);
      for (const sub of f.fields.values()) walk(sub);
    };
    walk(element);
    for (const f of arrays) layOut(f.item!, [table.name, ...(f.path.length ? f.path : ['items'])].join('_'), table, f.path);
  };
  layOut(root, name, null, []);

  const fill = (element: Field, nodes: Node[], parent: number | null) => nodes.forEach((node, i) => {
    const table = element.table!;
    const row: Cell[] = table.columns.map(() => null), from: (Span | null)[] = table.columns.map(() => null);
    const key = table.rows.push(row);
    table.from.push(from);
    (parent === null ? [key] : [key, parent, i + 1]).forEach((v, c) => { row[c] = v; from[c] = node.span; });
    const place = (n: Node, f: Field) => {
      if (n.kind === 'object') for (const [name, child] of n.fields) place(child, f.fields.get(name)!);
      else if (n.kind === 'array') { if (n.items.length) fill(f.item!, n.items, key); }
      else if (f.column >= 0) {
        from[f.column] = n.span;
        if (n.kind === 'value') row[f.column] = table.columns[f.column].type === 'text' ? n.text : n.cell;
      }
    };
    place(node, element);
  });
  fill(root, records, null);
  for (const t of tables) t.columns.forEach((c, i) => { c.nullable = t.rows.some(r => r[i] === null); });
  return { tables, warnings };
}

// One type for everything seen in a column.
function settle(f: Field, warn: (kind: Warning['kind'], path: string, message: string) => void): Type {
  const seen = [...f.looks.keys()];
  const only = (...allowed: Looks[]) => seen.every(l => allowed.includes(l));
  if (!seen.length) { warn('always null', f.label, 'is null every time, so text is a guess'); return 'text'; }
  if (only('integer', 'big integer')) return 'integer';
  if (only('integer', 'real')) return 'real';
  if (only('boolean')) return 'boolean';
  if (only('date')) return 'date';
  if (only('date', 'timestamp') || only('date', 'UTC timestamp')) return 'timestamp';
  if (only('text')) return 'text';
  if (only('integer', 'big integer', 'huge number', 'real')) {
    warn('number kept as text', f.label, seen.includes('huge number') ? 'has a number too big for its column type, so it is text with every digit kept'
      : 'has decimals and integers too long for a double, so it is text with every digit kept');
  } else if (only('date', 'timestamp', 'UTC timestamp', 'timestamp with an offset')) {
    warn('time kept as text', f.label, seen.includes('timestamp with an offset') ? 'has times with an offset from UTC, which a timestamp column would drop, so it is text'
      : 'has times in UTC and times with no zone, so it is text');
  } else warn('mixed types', f.label, `is ${list([...f.looks].map(([l, n]) => `${l} ${times(n)}`))}. The column is text`);
  return 'text';
}

const list = (items: string[]) => [items.slice(0, -1).join(', '), items[items.length - 1]].filter(Boolean).join(' and ');
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
const join = (label: string, key: string) => (/^[\p{L}\p{N}_$-]+$/u.test(key) ? (label ? `${label}.${key}` : key) : `${label}[${JSON.stringify(key)}]`);

// A name made of letters, digits and underscores. SQL Server stops at 128 characters, so leave room for a prefix.
const safe = (name: string) => name.replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^(?=\p{N})/u, '_').slice(0, 110) || 'field';

export type Value = Cell | Value[] | { [name: string]: Value };

// The records again, from the tables alone. What the tables cannot hold is gone: a null, a missing
// field, {} and [] all come back as missing (or as null inside an array), and a column that
// had to be text gives back text.
export function rebuild(tables: Table[]): Value[] {
  const lists = (t: Table): Map<Cell, Value[]> => {
    const inner = tables.filter(c => c.parent === t.name).map(c => ({ at: c.at, lists: lists(c) }));
    const spot = t.columns.findIndex(c => c.role === 'position'), owner = t.columns.findIndex(c => c.role === 'parent');
    const out = new Map<Cell, Value[]>();
    for (const row of spot < 0 ? t.rows : [...t.rows].sort((a, b) => Number(a[spot]) - Number(b[spot]))) {
      let record: Value = null;
      const put = (path: string[], v: Value) => {
        if (!path.length) { record = v; return; }
        let o = (record ??= {}) as { [name: string]: Value };
        path.forEach((name, i) => {
          const last = i === path.length - 1;
          // defineProperty, because a field may be called __proto__
          if (last || !Object.hasOwn(o, name)) Object.defineProperty(o, name, { value: last ? v : {}, enumerable: true, writable: true, configurable: true });
          o = o[name] as { [name: string]: Value };
        });
      };
      t.columns.forEach((c, i) => { if (c.role === 'data' && row[i] !== null) put(c.path, row[i]); });
      for (const { at, lists } of inner) { const list = lists.get(row[0]); if (list) put(at, list); }
      const key = owner < 0 ? null : row[owner];
      if (!out.has(key)) out.set(key, []);
      out.get(key)!.push(record);
    }
    return out;
  };
  const root = tables.find(t => t.parent === null);
  return (root && lists(root).get(null)) ?? [];
}

const quoteName = (name: string, dialect: Dialect) => (dialect === 'sqlite' ? `"${name}"` : `[${name}]`);

const SQLITE: Record<Type, string> = { integer: 'INTEGER', real: 'REAL', boolean: 'INTEGER', date: 'TEXT', timestamp: 'TEXT', text: 'TEXT' };
const FABRIC: Record<Type, string> = { integer: 'bigint', real: 'float', boolean: 'bit', date: 'date', timestamp: 'datetime2(6)', text: 'varchar' };

// varchar counts bytes. Twice the longest value seen, rounded up to a tidy size.
function varchar(t: Table, c: number): string {
  const longest = t.rows.reduce((n, r) => Math.max(n, new TextEncoder().encode(String(r[c] ?? '')).length), 0);
  return `varchar(${[50, 100, 250, 500, 1000, 2000, 4000].find(size => size >= longest * 2) ?? (longest <= 8000 ? 8000 : 'max')})`;
}

export function createTables(tables: Table[], dialect: Dialect = 'sqlite'): string {
  const q = (name: string) => quoteName(name, dialect);
  const keys: string[] = [];
  const made = tables.map(t => {
    const parent = tables.find(p => p.name === t.parent);
    const up = parent && q(parent.columns[0].name);
    const lines = t.columns.map((c, i) => {
      const comma = i < t.columns.length - 1 ? ',' : '', rest = c.nullable ? '' : ' NOT NULL';
      if (dialect === 'fabric') return `  ${q(c.name)} ${c.type === 'text' ? varchar(t, i) : FABRIC[c.type]}${rest || ' NULL'}${comma}`;
      if (c.role === 'key') return `  ${q(c.name)} INTEGER PRIMARY KEY${comma}`;
      if (parent && c.role === 'parent') return `  ${q(c.name)} INTEGER NOT NULL REFERENCES ${q(parent.name)} (${up})${comma}`;
      return `  ${q(c.name)} ${SQLITE[c.type]}${rest}${comma}${['boolean', 'date', 'timestamp'].includes(c.type) ? ` -- ${c.type}` : ''}`;
    });
    if (dialect === 'fabric') {
      const add = (name: string, key: string) => keys.push(`ALTER TABLE ${q(t.name)} ADD CONSTRAINT ${q(name)} ${key} NOT ENFORCED;`);
      add(`pk_${t.name}`, `PRIMARY KEY NONCLUSTERED (${q(t.columns[0].name)})`);
      if (parent) add(`fk_${t.name}`, `FOREIGN KEY (${up}) REFERENCES ${q(parent.name)} (${up})`);
    }
    return `CREATE TABLE ${q(t.name)} (\n${lines.join('\n')}\n);`;
  });
  return [...made, ...(keys.length ? [keys.join('\n')] : [])].join('\n\n') + '\n';
}

// T-SQL takes at most 1000 rows in one VALUES list.
export function insertRows(tables: Table[], dialect: Dialect = 'sqlite', batch = 500): string {
  const q = (name: string) => quoteName(name, dialect);
  const literal = (v: Cell, type: Type): string => {
    if (v === null) return 'NULL';
    if (typeof v === 'boolean') return v ? '1' : '0';
    if (typeof v !== 'string') return String(v);
    const s = dialect === 'fabric' && type === 'timestamp' ? v.replace(/Z$/, '') : v; // datetime2 has no zone
    // a NUL in the text would end the statement early
    return `'${s.replaceAll("'", "''").replaceAll('\0', dialect === 'sqlite' ? "' || char(0) || '" : "' + char(0) + '")}'`;
  };
  const out: string[] = [];
  for (const t of tables) for (let i = 0; i < t.rows.length; i += batch) {
    const rows = t.rows.slice(i, i + batch).map(r => `  (${r.map((v, c) => literal(v, t.columns[c].type)).join(', ')})`);
    out.push(`INSERT INTO ${q(t.name)} (${t.columns.map(c => q(c.name)).join(', ')}) VALUES\n${rows.join(',\n')};\n`);
  }
  return out.join('\n');
}

// A null is an empty cell and an empty string is "". Booleans are 1 and 0.
export function toCsv(t: Table): string {
  const cell = (v: Cell) => {
    if (v === null) return '';
    const s = typeof v === 'boolean' ? String(Number(v)) : String(v);
    return s === '' || /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [t.columns.map(c => cell(c.name)), ...t.rows.map(r => r.map(cell))].map(r => r.join(',')).join('\n') + '\n';
}
