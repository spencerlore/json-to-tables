# json-to-tables

Splits nested JSON into flat tables with keys between them, and writes the `CREATE TABLE`
statements. It reads a list of records, one record, or JSON Lines. The library is one
TypeScript file with no dependencies.

It writes SQL for SQLite and for a Microsoft Fabric warehouse. I have no Fabric to hand, so
that script has not been run there; see Limits.

## Use it

Not on npm. Clone it, then:

```
npm install
npm run build
npm test
```

After a build, `npm link` puts the command on your path. There are two made-up orders under
`examples/`, with an address, lines, discounts on the lines, and tags:

```
$ json-to-tables examples/orders.json
CREATE TABLE "orders" (
  "orders_key" INTEGER PRIMARY KEY,
  "id" TEXT NOT NULL,
  "placed_at" TEXT NOT NULL, -- timestamp
  "paid" INTEGER NOT NULL, -- boolean
  "customer_name" TEXT NOT NULL,
  "customer_address_city" TEXT NOT NULL,
  "customer_address_postcode" TEXT
);

CREATE TABLE "orders_lines" (
  "orders_lines_key" INTEGER PRIMARY KEY,
  "orders_key" INTEGER NOT NULL REFERENCES "orders" ("orders_key"),
  "position" INTEGER NOT NULL,
  "sku" TEXT NOT NULL,
  "qty" TEXT NOT NULL,
  "price" REAL NOT NULL
);
...
orders: 2 rows
orders_lines: 3 rows
orders_lines_discounts: 1 row
orders_tags: 2 rows
warning: lines[].qty is integer twice and text once. The column is text
```

The SQL goes to stdout. The counts and warnings go to stderr, so you can save the SQL by itself.

- `--insert` writes the rows too, as `INSERT` statements.
- `--csv <folder>` writes each table to a CSV file.
- `--dialect fabric` writes T-SQL for a Fabric warehouse.
- `--name orders` names the first table. Otherwise it is the file's name.
- Give `-` as the file to read stdin.

From code:

```ts
import { toTables, createTables, insertRows, toCsv, rebuild } from 'json-to-tables';

const { tables, warnings } = toTables(text, 'orders');
createTables(tables);            // or createTables(tables, 'fabric')
insertRows(tables);
toCsv(tables[0]);
rebuild(tables);                 // the records again, from the tables
```

Each table also has `from`, which holds the start and end of the piece of JSON behind every
cell. That is there for drawing it, or for pointing at the bad value.

## What goes where

- A nested object becomes columns on the same table, with its name in front: `customer_name`.
- A list of objects becomes a child table, with the parent's key and a `position` from 1.
- A list of plain values becomes a child table with a `value` column.
- A list of lists becomes a child table whose rows have child rows of their own, in `..._items`.
- Missing and null are both null.

Every table gets a generated key, counting from 1. If the data has its own `id` it stays as an
ordinary column next to it. I keep them apart because an `id` in JSON is only a field: it can
be missing, be repeated, or be a number in one record and text in the next, and the joins have
to work anyway. The generated key only means something inside one run. Load two files into
the same tables and you have to offset it.

## Types

A column's type comes from every value in it.

| Seen | Column |
| ---- | ------ |
| whole numbers | integer |
| whole numbers and decimals | real |
| true and false | boolean |
| `2026-03-01` | date |
| `2026-03-01T09:30:00`, all with `Z` or all without, and perhaps some dates | timestamp |
| only null | text, with a warning |
| anything else, or a mix | text, with a warning if it is a mix |

Text that looks like a number stays text, so `"007"` keeps its zeros. Times with an offset such
as `+02:00` stay text, because a `datetime2` column would lose the offset.

Whole numbers too long for a double are kept exactly, as BigInt, up to 64 bits. Past that the
column is text with every digit and a warning. Decimals are doubles, as in any JSON reader.

A field that is sometimes an object, sometimes a list and sometimes a plain value is split: each
kind goes where it would have gone by itself, and you get a warning.

## Names

Anything in a name other than letters, digits and underscores becomes an underscore, and every
name is quoted. If two fields want the same name (`a_b` next to a `b` inside `a`), the first one
in the data keeps it, the next becomes `a_b_2`, and that is reported. Case is ignored, because SQL
ignores it.

## How it works

It has its own JSON reader, about a hundred lines. `JSON.parse` rounds long numbers before you
can see them, and it cannot say where in the text a value came from. Then it goes over
the records twice: once to note every field and what was seen in it, and once to fill in the rows.

`rebuild` goes the other way and is how I test it. The tests make up 800 random documents, turn
them into tables and back, and compare. Every fourth one of the ones with steady types goes
through a real SQLite database on the way. A few things cannot come back:

- null, missing, `{}` and `[]` all come back as missing, or as null inside a list
- a column that had to become text gives back text
- it always gives a list, even if you started with one record

## Limits

- The Fabric script has not been run on a Fabric warehouse. I wrote it from Microsoft's
  documentation: `varchar` and not `nvarchar`, `bigint`, `bit`, `datetime2(6)`, and keys added by
  `ALTER TABLE` as `NOT ENFORCED`. The tests only check the text of it.
- `varchar` lengths are twice the longest value seen, rounded up. The next file may have a longer one.
- The types only know about the file you gave it. A field that happens never to be null there is
  `NOT NULL`.
- An object used as a lookup, with ids for names, gets a column for every id.
- The whole file is read into memory. It is not for files of many gigabytes.
- Objects and lists can be nested 200 deep at most.
- `npm test` runs the TypeScript directly and uses Node's own SQLite, so it needs Node 22.18 or newer.

## Licence

MIT
