#!/usr/bin/env node
// json-to-tables <file | -> [options]    Tables from a JSON file, as SQL or as CSV files.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { JsonError, createTables, insertRows, toCsv, toTables } from './json-to-tables.ts';

const USAGE = `usage: json-to-tables <file | -> [options]
  --name <table>         name of the first table (default: the file's name)
  --dialect <name>       sqlite or fabric (default: sqlite)
  --insert               write the rows too, as INSERT statements
  --csv <folder>         write each table to a CSV file in this folder`;

function stop(message: string): never {
  console.error(message);
  process.exit(2);
}

function options() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { name: { type: 'string' }, dialect: { type: 'string', default: 'sqlite' }, insert: { type: 'boolean' }, csv: { type: 'string' } }
    });
    if (positionals.length !== 1) stop(USAGE);
    return { ...values, file: positionals[0] };
  } catch (err) {
    return stop(`json-to-tables: ${(err as Error).message}\n${USAGE}`);
  }
}

const { file, name, dialect, insert, csv } = options();
if (dialect !== 'sqlite' && dialect !== 'fabric') stop(`json-to-tables: --dialect is sqlite or fabric, not ${dialect}`);

try {
  const text = readFileSync(file === '-' ? 0 : file, 'utf8');
  const { tables, warnings } = toTables(text, name ?? (file === '-' ? 'records' : basename(file, extname(file))));
  console.log(createTables(tables, dialect));
  if (insert) console.log(insertRows(tables, dialect));
  if (csv) {
    mkdirSync(csv, { recursive: true });
    for (const t of tables) writeFileSync(join(csv, `${t.name}.csv`), toCsv(t));
  }
  // on stderr, so the SQL can be piped or saved by itself
  for (const t of tables) console.error(`${t.name}: ${t.rows.length} ${t.rows.length === 1 ? 'row' : 'rows'}`);
  for (const w of warnings) console.error(`warning: ${w.path} ${w.message}`);
} catch (err) {
  if (err instanceof JsonError) stop(`${file}: ${err.message}`);
  if ((err as NodeJS.ErrnoException).code) stop(`json-to-tables: ${(err as Error).message}`);
  throw err;
}
