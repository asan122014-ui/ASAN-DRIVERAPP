import test from "node:test";
import assert from "node:assert/strict";
import {getHealthStatus} from "../services/healthStatus.js";
test("Existing health status contract is unchanged by default",()=>{
 for(const ready of [0,1]){
  const h=getHealthStatus(ready);
  assert.equal(h.httpStatus,ready?200:503);
  assert.equal(h.body.success,!!ready);
  assert.equal(h.body.database,ready?"connected":"disconnected");
  assert.equal(Object.hasOwn(h.body,"captainMaintenance"),false);
 }
});
test("Maintenance is explicit, additive and never disguises database outage",()=>{
 const yes=getHealthStatus(1,{captainMaintenance:true});
 assert.equal(yes.body.captainMaintenance,true);assert.equal(yes.httpStatus,200);
 const no=getHealthStatus(0,{captainMaintenance:true});
 assert.equal(no.body.captainMaintenance,true);assert.equal(no.httpStatus,503);
 assert.equal(Object.hasOwn(getHealthStatus(1,{captainMaintenance:"true"}).body,"captainMaintenance"),false);
});
