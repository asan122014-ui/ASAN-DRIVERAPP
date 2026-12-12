import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {createSql} from './identityRidePg.js';
import {exerciseRoutes} from './identityRideChecks.js';

test('ASAN sign-in, GPS and notification routes on local PostgreSQL',async t=>{const db=new PGlite();t.after(()=>db.close());await db.exec(createSql);await exerciseRoutes(t,db);});
