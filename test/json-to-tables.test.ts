import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { JsonError, createTables, insertRows, parse, rebuild, toCsv, toTables } from '../src/json-to-tables.ts';
import type { Cell, Table, Value } from '../src/json-to-tables.ts';

const read = (data: unknown, name?: string) => toTables(JSON.stringify(data), name);
const names = (t: Table) => t.columns.map(c => c.name);
const column = (t: Table, name: string) => t.columns.find(c => c.name === name)!;
const typeOf = (...values: unknown[]) => {
  const { tables, warnings } = read(values.map(v => ({ v })));
  return [column(tables[0], 'v').type, warnings.map(w => w.kind).join()];
};

const load = (tables: Table[]) => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  db.exec(createTables(tables));
  db.exec(insertRows(tables));
  return db;
};
// The same tables with their rows read out of SQLite instead.
const fromSqlite = (tables: Table[]): Table[] => {
  const db = load(tables);
  return tables.map(t => {
    const all = db.prepare(`SELECT * FROM "${t.name}"`);
    all.setReadBigInts(true);
    const rows = all.all().map(r => t.columns.map((c): Cell => {
      const v = r[c.name] as Cell;
      if (typeof v !== 'bigint') return v;
      return c.type === 'boolean' ? v === 1n : Number.isSafeInteger(Number(v)) ? Number(v) : v;
    }));
    return { ...t, rows };
  });
};

const ORDERS = [
  { id: 7, customer: { name: 'Ada', address: { city: 'Leeds' } }, lines: [{ sku: 'A', qty: 2, offers: [{ code: 'X' }] }, { sku: 'B', qty: 1 }], tags: ['gift', 'red'] },
  { id: 9, customer: { name: 'Bram' }, lines: [{ sku: 'A', qty: 5, offers: [{ code: 'Y' }, { code: 'Z' }] }], tags: [] }
];

test('nested objects become prefixed columns on the same table', () => {
  const [orders] = read(ORDERS, 'orders').tables;
  assert.deepEqual(names(orders), ['orders_key', 'id', 'customer_name', 'customer_address_city']);
  assert.deepEqual(orders.rows, [[1, 7, 'Ada', 'Leeds'], [2, 9, 'Bram', null]]);
  assert.equal(column(orders, 'customer_name').nullable, false);
  assert.equal(column(orders, 'customer_address_city').nullable, true);
});

test('arrays become child tables, as deep as they go', () => {
  const { tables, warnings } = read(ORDERS, 'orders');
  assert.deepEqual(tables.map(t => [t.name, t.parent]), [['orders', null], ['orders_lines', 'orders'], ['orders_lines_offers', 'orders_lines'], ['orders_tags', 'orders']]);
  assert.deepEqual(names(tables[1]), ['orders_lines_key', 'orders_key', 'position', 'sku', 'qty']);
  assert.deepEqual(tables[1].rows, [[1, 1, 1, 'A', 2], [2, 1, 2, 'B', 1], [3, 2, 1, 'A', 5]]);
  assert.deepEqual(tables[2].rows, [[1, 1, 1, 'X'], [2, 3, 1, 'Y'], [3, 3, 2, 'Z']]);
  assert.deepEqual(names(tables[3]), ['orders_tags_key', 'orders_key', 'position', 'value']);
  assert.deepEqual(warnings, []);
});

test('one record, a list and JSON Lines', () => {
  const list = toTables('[{"a":1},{"a":2}]').tables;
  assert.deepEqual(toTables('{"a":1}\n{"a":2}\n').tables[0].rows, list[0].rows);
  assert.deepEqual(toTables('\ufeff{"a":1}\r\n\r\n{"a":2}').tables[0].rows, list[0].rows);
  assert.deepEqual(toTables('{"a":1}').tables[0].rows, [[1, 1]]);
  assert.deepEqual(toTables('[]').tables[0].rows, []);
  assert.throws(() => toTables('{"a":1} {"a":2}'), /line 1, column 9: the JSON has already ended/);
});

test('arrays of arrays', () => {
  const { tables } = read([{ grid: [[1, 2], [], [3]] }]);
  assert.deepEqual(tables.map(t => t.name), ['records', 'records_grid', 'records_grid_items']);
  assert.deepEqual(tables[1].rows, [[1, 1, 1], [2, 1, 2], [3, 1, 3]]);
  assert.deepEqual(tables[2].rows, [[1, 1, 1, 1], [2, 1, 2, 2], [3, 3, 1, 3]]);
  assert.deepEqual(rebuild(tables), [{ grid: [[1, 2], null, [3]] }]);
});

test('column types', () => {
  assert.deepEqual(typeOf(1, 2), ['integer', '']);
  assert.deepEqual(typeOf(1, 2.5), ['real', '']);
  assert.deepEqual(typeOf(true, null), ['boolean', '']);
  assert.deepEqual(typeOf('2026-02-28', '2024-02-29'), ['date', '']);
  assert.deepEqual(typeOf('2026-03-01T09:30:00', '2026-03-01 09:30:00.123456'), ['timestamp', '']);
  assert.deepEqual(typeOf('2026-03-01', '2026-03-01T09:30:00Z'), ['timestamp', '']);
  assert.deepEqual(typeOf('2026-02-29', '2025-02-29'), ['text', '']);
  assert.deepEqual(typeOf('2026-03-01T24:00:00'), ['text', '']);
  assert.deepEqual(typeOf('1', 'true', '007'), ['text', '']);
  assert.deepEqual(typeOf(null, null), ['text', 'always null']);
});

test('mixed types are text, with a warning', () => {
  assert.deepEqual(typeOf(1, true), ['text', 'mixed types']);
  assert.deepEqual(typeOf('2026-03-01', 'n/a'), ['text', 'mixed types']);
  const { tables, warnings } = toTables('[{"qty":1},{"qty":"six"},{"qty":2.50},{"qty":3}]');
  assert.deepEqual(tables[0].rows.map(r => r[1]), ['1', 'six', '2.50', '3']);
  assert.equal(warnings[0].message, 'is integer twice and text once and real once. The column is text');
});

test('times that a timestamp column would change stay text', () => {
  assert.deepEqual(typeOf('2026-03-01T09:30:00+02:00'), ['text', 'time kept as text']);
  assert.deepEqual(typeOf('2026-03-01T09:30:00', '2026-03-01T09:30:00Z'), ['text', 'time kept as text']);
});

test('long integers keep every digit', () => {
  const { tables, warnings } = toTables('[{"v":9007199254740993},{"v":-9223372036854775808},{"v":1}]');
  assert.deepEqual(tables[0].rows.map(r => r[1]), [9007199254740993n, -9223372036854775808n, 1]);
  assert.equal(tables[0].columns[1].type, 'integer');
  assert.deepEqual(warnings, []);
  assert.deepEqual(fromSqlite(tables)[0].rows, tables[0].rows);

  const huge = toTables('[{"v":9223372036854775808},{"v":1}]');
  assert.deepEqual(huge.tables[0].rows.map(r => r[1]), ['9223372036854775808', '1']);
  assert.equal(huge.warnings[0].kind, 'number kept as text');
  // a double would round the first one
  assert.deepEqual(toTables('[{"v":9007199254740993},{"v":0.5}]').tables[0].rows.map(r => r[1]), ['9007199254740993', '0.5']);
  assert.deepEqual(toTables('[{"v":1e999}]').tables[0].rows[0][1], '1e999');
});

test('a field that is sometimes an object and sometimes not', () => {
  const data = [{ at: { city: 'Leeds' } }, { at: 'unknown' }, { at: ['Lyon', 'Oslo'] }, { at: null }];
  const { tables, warnings } = read(data);
  assert.deepEqual(names(tables[0]), ['records_key', 'at', 'at_city']);
  assert.deepEqual(tables[0].rows, [[1, null, 'Leeds'], [2, 'unknown', null], [3, null, null], [4, null, null]]);
  assert.deepEqual(tables[1].rows.map(r => r[3]), ['Lyon', 'Oslo']);
  assert.equal(warnings[0].message, 'is an object once and an array once and a plain value once. Each goes where it would have gone by itself');
  assert.deepEqual(rebuild(tables), [...data.slice(0, 3), null]);
});

test('a name that is taken gets a number', () => {
  const { tables, warnings } = read([{ a_b: 1, a: { b: 2 }, A_B: 3, records_key: 'mine' }]);
  assert.deepEqual(names(tables[0]), ['records_key', 'a_b', 'a_b_2', 'A_B_3', 'records_key_2']);
  assert.deepEqual(warnings.map(w => [w.kind, w.path]), [['renamed', 'a.b'], ['renamed', 'A_B'], ['renamed', 'records_key']]);
  assert.deepEqual(rebuild(tables), [{ a_b: 1, a: { b: 2 }, A_B: 3, records_key: 'mine' }]);

  const child = read([{ a_b: [1], a: { b: [2] } }, { a_b: [{ position: 'left', value: 5 }, 6] }]);
  assert.deepEqual(child.tables.map(t => t.name), ['records', 'records_a_b', 'records_a_b_2']);
  assert.deepEqual(names(child.tables[1]), ['records_a_b_key', 'records_key', 'position', 'value', 'position_2', 'value_2']);
});

test('names that are not safe in SQL', () => {
  const data = [{ 'order date': 1, '2nd': 2, 'x"; DROP TABLE t; --': 3, '': 4, 'caf\u00e9': 5, '__proto__x': 6 }];
  const { tables } = read(data, 'my-orders.v2');
  assert.deepEqual(names(tables[0]), ['my_orders_v2_key', 'order_date', '_2nd', 'x_DROP_TABLE_t_', 'field', 'caf\u00e9', '__proto__x']);
  assert.equal((load(tables).prepare('SELECT "caf\u00e9" AS c FROM my_orders_v2').get() as { c: number }).c, 5);
  assert.deepEqual(rebuild(tables), data);
});

test('fields called __proto__ and constructor are only fields', () => {
  const { tables } = toTables('[{"__proto__":{"a":1},"constructor":{"b":2}}]');
  assert.equal(JSON.stringify(rebuild(tables)), '[{"__proto__":{"a":1},"constructor":{"b":2}}]');
});

test('what leaves no trace is reported', () => {
  const { warnings } = toTables('[{"a":{},"b":[],"c":null,"d":1,"d":2}]');
  assert.deepEqual(warnings.map(w => [w.kind, w.path]), [['repeated key', 'd'], ['always empty', 'a'], ['always empty', 'b'], ['always null', 'c']]);
});

test('errors say where and what', () => {
  const says = (text: string, message: string) => assert.throws(() => parse(text), (e: unknown) => e instanceof JsonError && e.message === message, `${text} should give: ${message}`);
  says('', 'line 1, column 1: there is no JSON here');
  says('{\n  "a": 1,\n}', 'line 2, column 9: a comma with nothing after it');
  says('{\n  "a": 1\n  "b": 2\n}', 'line 3, column 3: expected a comma or }');
  says('[1, 2', 'line 1, column 1: this array is never closed');
  says('{"a":', 'line 1, column 6: the text ends where a value should be');
  says('{"a": \'x\'}', 'line 1, column 7: JSON strings need double quotes');
  says('{a: 1}', 'line 1, column 2: expected a name in double quotes');
  says('{"a" 1}', 'line 1, column 6: expected a colon after the name');
  says('["abc\n"]', 'line 1, column 2: this string is never closed');
  says('["\\x"]', 'line 1, column 3: not an escape that JSON knows');
  says('[NaN]', 'line 1, column 2: "NaN" is not a JSON value');
  says('[01]', 'line 1, column 3: expected a comma or ]');
  says('['.repeat(300), 'line 1, column 201: nested more than 200 deep');
});

test('every cell knows the piece of text it came from', () => {
  const text = JSON.stringify(ORDERS, null, 2);
  for (const t of toTables(text).tables) t.rows.forEach((row, r) => row.forEach((v, c) => {
    const span = t.from[r][c];
    if (t.columns[c].role === 'data') assert.deepEqual(span && JSON.parse(text.slice(...span)), v);
    else assert.ok(span);
  }));
});

test('SQLite takes it and answers questions', () => {
  const { tables } = read(ORDERS, 'orders');
  const db = load(tables);
  const rows = db.prepare('SELECT o.id, count(*) AS lines, sum(l.qty) AS qty FROM orders o JOIN orders_lines l ON l.orders_key = o.orders_key GROUP BY o.id ORDER BY o.id').all();
  assert.deepEqual(rows.map(r => ({ ...r })), [{ id: 7, lines: 2, qty: 3 }, { id: 9, lines: 1, qty: 5 }]);
  assert.throws(() => db.exec('INSERT INTO orders_lines VALUES (99, 42, 1, \'C\', 1)'), /FOREIGN KEY/);
});

test('awkward text survives the trip through SQLite', () => {
  const data = [{ a: "it's", b: 'two\nlines', c: 'nul\0inside', d: '', e: '\u96ea \ud83d\ude00', f: false, g: 1e-7, h: 1e21 }];
  const { tables } = read(data);
  assert.deepEqual(rebuild(fromSqlite(tables)), data);
});

test('the Fabric script', () => {
  const { tables } = read([{ id: 1, name: 'Ada', ok: true, due: '2026-03-01', at: '2026-03-01T09:30:00Z', rate: 0.5, long: '\u00e9'.repeat(60), tags: ['x'] }], 'orders');
  assert.equal(createTables(tables, 'fabric'), `CREATE TABLE [orders] (
  [orders_key] bigint NOT NULL,
  [id] bigint NOT NULL,
  [name] varchar(50) NOT NULL,
  [ok] bit NOT NULL,
  [due] date NOT NULL,
  [at] datetime2(6) NOT NULL,
  [rate] float NOT NULL,
  [long] varchar(250) NOT NULL
);

CREATE TABLE [orders_tags] (
  [orders_tags_key] bigint NOT NULL,
  [orders_key] bigint NOT NULL,
  [position] bigint NOT NULL,
  [value] varchar(50) NOT NULL
);

ALTER TABLE [orders] ADD CONSTRAINT [pk_orders] PRIMARY KEY NONCLUSTERED ([orders_key]) NOT ENFORCED;
ALTER TABLE [orders_tags] ADD CONSTRAINT [pk_orders_tags] PRIMARY KEY NONCLUSTERED ([orders_tags_key]) NOT ENFORCED;
ALTER TABLE [orders_tags] ADD CONSTRAINT [fk_orders_tags] FOREIGN KEY ([orders_key]) REFERENCES [orders] ([orders_key]) NOT ENFORCED;
`);
  assert.match(insertRows(tables, 'fabric'), /'2026-03-01T09:30:00'/);
  const many = read(Array.from({ length: 1200 }, (_, n) => ({ n })));
  assert.equal(insertRows(many.tables, 'fabric').match(/INSERT INTO/g)!.length, 3);
});

test('CSV tells a null from an empty string', () => {
  const { tables } = read([{ a: '', b: 'x,"y"', c: true }, { c: false }]);
  assert.equal(toCsv(tables[0]), 'records_key,a,b,c\n1,"","x,""y""",1\n2,,,0\n');
});

// A small seeded generator, so a failure can be run again.
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, pick: <T>(list: T[]) => list[below(list.length)] };
}
type Random = ReturnType<typeof random>;

const FIELDS = ['a', 'b', 'a_b', 'A', 'value', 'position', 'records_key', 'order date', 'x.y', ''];
const PLAIN: Record<string, (r: Random) => Value> = {
  integer: r => r.below(2000) - 1000,
  real: r => (r.below(2000) - 1000) / 8,
  boolean: r => r.below(2) === 1,
  date: r => `2026-0${1 + r.below(9)}-1${r.below(10)}`,
  text: r => r.pick(["it's", '', 'null', '12', 'a "b"', 'line\nbreak', '\u00fc'])
};

// A shape first, then records that follow it, so every field keeps to one type.
type Shape = { plain: string } | { list: Shape } | { fields: [string, Shape][] };
const shape = (r: Random, depth: number): Shape => {
  const roll = r.below(depth > 3 ? 4 : 10);
  if (roll < 4) return { plain: r.pick(Object.keys(PLAIN)) };
  if (roll < 7) return { list: shape(r, depth + 1) };
  return { fields: FIELDS.filter(() => r.below(3) === 0).map(name => [name, shape(r, depth + 1)]) };
};
const follow = (r: Random, s: Shape): Value => {
  if (r.below(8) === 0) return null;
  if ('plain' in s) return PLAIN[s.plain](r);
  if ('list' in s) return Array.from({ length: r.below(4) }, () => follow(r, s.list));
  return Object.fromEntries(s.fields.filter(() => r.below(5) > 0).map(([name, sub]) => [name, follow(r, sub)]));
};
// No shape at all: anything can be anywhere.
const anything = (r: Random, depth = 0): Value => {
  const roll = r.below(depth > 3 ? 6 : 10);
  if (roll === 0) return null;
  if (roll < 6) return PLAIN[r.pick(Object.keys(PLAIN))](r);
  if (roll < 8) return Array.from({ length: r.below(4) }, () => anything(r, depth + 1));
  return Object.fromEntries(FIELDS.filter(() => r.below(3) === 0).map(name => [name, anything(r, depth + 1)]));
};

// What the README says is lost: null, missing, {} and [] are one and the same.
const tidy = (v: Value): Value => {
  if (Array.isArray(v)) return v.length ? v.map(tidy) : null;
  if (v === null || typeof v !== 'object') return v;
  const kept = Object.entries(v).map(([k, sub]) => [k, tidy(sub)] as const).filter(([, sub]) => sub !== null);
  return kept.length ? Object.fromEntries(kept) : null;
};
const asText = (v: Value): Value =>
  Array.isArray(v) ? v.map(asText) : v === null ? null : typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, sub]) => [k, asText(sub)])) : String(v);

test('random documents with steady types come back exactly, through SQLite too', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const r = random(seed), s: Shape = { fields: FIELDS.filter(() => r.below(2) === 0).map(name => [name, shape(r, 1)]) };
    const records = Array.from({ length: 1 + r.below(6) }, () => follow(r, s));
    const { tables } = read(records);
    assert.deepEqual(rebuild(tables), records.map(tidy), `seed ${seed}`);
    if (seed % 4 === 0) assert.deepEqual(rebuild(fromSqlite(tables)), records.map(tidy), `seed ${seed}, through SQLite`);
  }
});

test('random documents with anything anywhere come back, give or take the type', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const r = random(seed), records = Array.from({ length: 1 + r.below(5) }, () => anything(r));
    const { tables } = read(records);
    assert.deepEqual(rebuild(tables).map(asText), records.map(tidy).map(asText), `seed ${seed}`);
    if (seed % 4 === 0) load(tables);
  }
});

test('the reader agrees with JSON.parse', () => {
  const plain = (n: ReturnType<typeof parse>[number]): unknown =>
    n.kind === 'object' ? Object.fromEntries([...n.fields].map(([k, v]) => [k, plain(v)])) : n.kind === 'array' ? n.items.map(plain) : n.kind === 'null' ? null : n.cell;
  const marks = ['{', '}', '[', ']', ',', ':', '"', '\\', 'n', '0', '-', ' ', '\n', 'e'];
  let broken = 0;
  for (let seed = 1; seed <= 3000; seed++) {
    const r = random(seed);
    let text = JSON.stringify(anything(r), null, r.below(3));
    if (seed % 2) { const at = r.below(text.length + 1); text = text.slice(0, at) + r.pick(marks) + text.slice(at + r.below(2)); }
    let want: unknown, ok = true;
    try { want = JSON.parse(text); } catch { ok = false; broken++; }
    if (ok) assert.deepEqual(plain(parse(text)[0]), want, JSON.stringify(text));
    // JSON Lines is the one thing read here that JSON.parse refuses
    else assert.ok((() => { try { return parse(text).length > 1; } catch (e) { return e instanceof JsonError; } })(), JSON.stringify(text));
  }
  assert.ok(broken > 500);
});
