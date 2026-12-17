// Read-only contact matching for legacy panel cards. Never creates accounts or
// crosses an institute boundary, and never matches a person by name alone.
export async function resolveInstituteRecordLink(client,institute,module,data){
 const phone=value=>String(value??'').replace(/\D/g,'').replace(/^91(?=\d{10}$)/,'');
 if(['Drivers','Parents'].includes(module)){
  const email=String(data?.Email??'').trim().toLowerCase(),number=phone(data?.[module==='Drivers'?'Phone number':'Phone']);
  if(!email||!/^\d{10}$/.test(number))return null;
  const table=module==='Drivers'?'drivers':'parents';
  const rows=(await client.query(`SELECT "_id" FROM asan_app.active_${table} WHERE "instituteId"=$1 AND "accountSource"='institute' AND email=$2 AND phone=ANY($3::text[]) LIMIT 2`,[institute._id,email,[number,'91'+number,'+91'+number]])).rows;
  return rows.length===1?{model:module==='Drivers'?'Driver':'Parent',id:rows[0]._id}:null;
 }
 if(module!=='Students')return null;
 const name=String(data?.['Student name']??'').trim().toLowerCase(),number=phone(data?.['Parent phone']);if(!name||!/^\d{10}$/.test(number))return null;
 const parents=(await client.query(`SELECT DISTINCT p."_id" FROM asan_app.active_parents p JOIN asan_app.institute_records r ON r.module='Parents' AND r."instituteName"=$1 AND ((r."coreLink"->>'model'='Parent' AND r."coreLink"->>'id'=p."_id") OR (r."coreLink" IS NULL AND lower(btrim(r.data->>'Email'))=p.email AND right(regexp_replace(r.data->>'Phone','[^0-9]','','g'),10)=right(regexp_replace(p.phone,'[^0-9]','','g'),10))) WHERE p."instituteId"=$2 AND p."accountSource"='institute' AND p.phone=ANY($3::text[]) LIMIT 2`,[institute.name,institute._id,[number,'91'+number,'+91'+number]])).rows;
 if(parents.length!==1)return null;
 for(const [table,school,model] of [['children','school','Child'],['students','schoolName','Student']]){
  const rows=(await client.query(`SELECT "_id" FROM asan_app.active_${table} WHERE "instituteId"=$1 AND "accountSource"='institute' AND "parentId"=$2 AND lower(btrim(name))=$3 AND lower(btrim("${school}"))=lower(btrim($4)) LIMIT 2`,[institute._id,parents[0]._id,name,institute.name])).rows;
  if(rows.length)return rows.length===1?{model,id:rows[0]._id}:null;
 }
 return null;
}
