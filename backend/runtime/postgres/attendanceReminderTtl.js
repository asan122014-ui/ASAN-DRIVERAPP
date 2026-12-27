const DAY=86400000,IST=19800000;
export function attendanceReminderTtl(createdAt,now){
 if(createdAt==null)return 0;
 const created=+new Date(createdAt),current=+new Date(now);
 if(!Number.isFinite(created)||!Number.isFinite(current)||current<created)return 0;
 const hour=new Date(created+IST).getUTCHours();
 if(hour>=6&&hour<21)return 0;
 const midnight=Math.floor((created+IST)/DAY)*DAY-IST;
 const close=midnight+(hour>=21?DAY:0)+6*3600000;
 return Math.max(0,Math.floor((close-current)/1000)*1000);
}
