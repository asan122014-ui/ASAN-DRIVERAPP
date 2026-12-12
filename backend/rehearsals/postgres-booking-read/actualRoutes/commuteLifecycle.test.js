import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {createSql} from './postgresAdapter.js';
import {exerciseRoutes} from './commuteLifecycleChecks.js';

test('Office and Tuition end-to-end route checks on local PostgreSQL',async t=>{const db=new PGlite();t.after(()=>db.close());await db.exec(createSql);await exerciseRoutes(t,db);});
