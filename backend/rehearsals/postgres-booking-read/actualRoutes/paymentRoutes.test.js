import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {createSql} from './paymentPg.js';
import {exercisePayments} from './paymentChecks.js';
test('ASAN booking payments and billing on local PostgreSQL',async t=>{
  const instance=new PGlite();t.after(()=>instance.close());await instance.exec(createSql);
  await exercisePayments(t,{query:(...args)=>instance.query(...args),transaction:job=>instance.transaction(job)});
});
