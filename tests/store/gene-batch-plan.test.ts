/** tests/store/gene-batch-plan.test.ts — keep batch gene resolution on indexed key lookups. */
import { expect, it } from 'vitest';
import { hgncSchema } from '../../src/store/rebuild-hgnc.js';
import { resolveGenes } from '../../src/store/resolve-gene.js';
import { openSqlite } from '../../src/store/sqlite.js';

it('uses the entire HGNC lookup key for each requested gene', () => {
  const db = openSqlite(':memory:');
  try {
    db.exec(hgncSchema);
    db.exec(
      "INSERT INTO hgnc_genes VALUES ('HGNC:10','AAA'); INSERT INTO hgnc_keys VALUES ('current','AAA','HGNC:10')",
    );
    const plans: string[] = [];
    const results = resolveGenes(
      {
        ...db,
        prepare(sql) {
          const statement = db.prepare(sql);
          return {
            ...statement,
            all(...args) {
              plans.push(
                ...db
                  .prepare(`EXPLAIN QUERY PLAN ${sql}`)
                  .all(...args)
                  .map((row) => String(row.detail)),
              );
              return statement.all(...args);
            },
          };
        },
      },
      ['aaa', 'unknown', 'AAA'],
    );
    expect(results).toEqual([
      { id: 'HGNC:10', symbol: 'AAA' },
      null,
      { id: 'HGNC:10', symbol: 'AAA' },
    ]);
    expect(plans.some((plan) => plan.includes('namespace=? AND key=?'))).toBe(true);
  } finally {
    db.close();
  }
});
