import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {createSql} from './pickupRushPg.js';
import {exerciseRush} from './pickupRushChecks.js';
test('Full School ride and pickup traffic on local PostgreSQL',async t=>{
  const instance=new PGlite();t.after(()=>instance.close());await instance.exec(createSql);
  await exerciseRush(t,{query:(...a)=>instance.query(...a),transaction:f=>instance.transaction(f)},{quick:true});
});
