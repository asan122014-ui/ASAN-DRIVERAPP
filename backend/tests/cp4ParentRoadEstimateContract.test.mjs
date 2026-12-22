import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import express from 'express';
import {createSchoolBookingsRouter} from '../persistence/postgres/schoolBookings.js';
import {createParentRouteEstimator} from '../services/postgresParentRoutes.js';

test('installed Parent booking contract exposes verified meters for estimate and quote',async()=>{
 const parent='a'.repeat(24);
 let valid=true,calls=0,duration='513s';
 const provider=createParentRouteEstimator({apiKey:'fictional',fetchImpl:async()=>{
  calls++;
  return {ok:true,json:async()=>({routes:valid?[{distanceMeters:2345,duration}]:[]})};
 }});
 const pool={connect:async()=>assert.fail('unexpected transaction'),query:async(sql)=>{
  if(sql.startsWith('SELECT * FROM asan_app.parents'))return {rows:[{_id:parent,isActive:true,accountSource:'individual'}]};
  if(sql.startsWith('INSERT INTO asan_app.loginbudgets'))return {rows:[{}]};
  assert.fail('unexpected database query');
 }};
 const app=express();app.use(express.json());
 app.use('/api/bookings',createSchoolBookingsRouter(pool,{
  authenticate:async()=>({id:parent}),routeEstimator:async(pickup,drop,{signal})=>{
   const value=await provider({pickup,drop,signal});
   return {distanceKm:value.routeDistance,durationMinutes:value.estimatedDuration};
  },
 }));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 try {
  const post=async(path,body)=>fetch('http://127.0.0.1:'+server.address().port+'/api/bookings/'+path,{method:'POST',headers:{Authorization:'Bearer fictional','Content-Type':'application/json'},body:JSON.stringify(body)});
  const points={pickupCoordinates:{lat:1,lng:2},dropoffCoordinates:{lat:3,lng:4}};
  let res=await post('route-estimate',points);assert.equal(res.status,200);
  assert.deepEqual((await res.json()).data,{distanceMeters:2345,distanceKm:2.345,durationMinutes:9});
  res=await post('quote',{child:{name:'Fictional',age:8,school:'Fixture'},vehicleType:'AUTO',route:{...points,pickup:'A',dropoff:'B',pickupTime:'08:00',schoolPickupTime:'15:00',distanceMeters:999}});
  assert.equal(res.status,200);const quote=(await res.json()).data;
  assert.equal(quote.route.distanceMeters,2345);assert.equal(quote.route.durationMinutes,9);
  duration='15s';res=await post('route-estimate',points);assert.equal(res.status,200);assert.equal((await res.json()).data.durationMinutes,1);
  valid=false;res=await post('route-estimate',points);assert.equal(res.status,503);assert.equal((await res.json()).data,undefined);
  assert.equal(calls,4);
 }finally{await new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));}
});
