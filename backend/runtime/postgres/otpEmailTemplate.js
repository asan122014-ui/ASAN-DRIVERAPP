// Transactional OTP presentation only. No authentication logic or provider calls.
const parentBrand=Object.freeze({name:'ASAN Rides',label:'PARENT APP',logo:'https://parent.asanrides.com/Logo.png',width:220,height:54});
const captainBrand=Object.freeze({name:'Asanrides Captain',label:'CAPTAIN APP',logo:'https://driver.asanrides.com/onboarding/ASAN_Captain_Logo_Final.png',width:220,height:74});
const platformBrand=Object.freeze({...parentBrand,label:'SECURE VERIFICATION'});
const instituteBrand=Object.freeze({...parentBrand,label:'INSTITUTE PORTAL'});
const adminBrand=Object.freeze({...parentBrand,label:'ADMIN PORTAL'});
const copy=Object.freeze({
 parent_login:[parentBrand,'Your sign-in code','Sign in securely','Use this one-time verification code to sign in to your ASAN Rides account.'],
 parent_register:[parentBrand,'Verify your email','Verify your email','Use this code to verify your email and complete your ASAN Rides registration.'],
 driver_login:[captainBrand,'Your sign-in code','Sign in securely','Use this one-time verification code to sign in to your Captain account.'],
 driver_register:[captainBrand,'Verify your email','Verify your email','Use this code to verify your email and complete your Captain registration.'],
 parent_email_current:[parentBrand,'Confirm your email change','Confirm your email change','Enter this code in the current email verification field to authorize your requested email change.'],
 parent_email_new:[parentBrand,'Verify your new email','Verify your new email','Enter this code in the new email verification field to verify your requested email change.'],
 parent_close_account:[parentBrand,'Account verification code','Confirm account closure','This code is for a request to close your ASAN Rides account. Continue only if you requested account closure.'],
 'admin-login':[adminBrand,'Your sign-in code','Sign in securely','Use this one-time verification code to sign in to the ASAN Rides Admin portal.'],
 institute_invite_signup:[instituteBrand,'Verify your email','Verify your email','Use this code to continue your Institute portal registration.'],
 institute_request_email:[instituteBrand,'Verify your email','Verify your email','Use this code to verify your email for your Institute registration request.'],
 institute_self_signup:[instituteBrand,'Verify your email','Verify your email','Use this code to continue your Institute portal registration.'],
});
const fallback=Object.freeze([platformBrand,'Your verification code','Verify your identity','Use this code to continue the verification you requested in ASAN Rides.']);
const expiry='For your security, this code is valid for up to 5 minutes from the time it was requested.';
const copyHint='Use Copy code if your email app offers it. Otherwise, select the six digits and copy them.';
const safety='Never share this code, even with someone claiming to be from ASAN Rides. If you did not request it, you can safely ignore this email.';
export function makeOtpEmail({code,purpose}){
 if(typeof code!=='string'||!/^\d{6}$/.test(code))throw Object.assign(new Error('SQL_OTP_MESSAGE_INVALID'),{code:'SQL_OTP_MESSAGE_INVALID'});
 const [brand,subject,title,description]=Object.hasOwn(copy,purpose)?copy[purpose]:fallback;
 return {
  subject:brand.name+' | '+subject,
  text:brand.name+'\n'+title+'\n\n'+description+'\n\nYour verification code is '+code+'.\n\n'+copyHint+'\n'+expiry+'\n\n'+safety+'\n\nEvery Ride, With Care.',
  html:`<!doctype html>
<html lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#fff9ed;color:#171717;font-family:Arial,'Segoe UI',sans-serif;">
 <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#fff9ed;"><tr><td align="center" style="padding:25px 12px;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:480px;background:#ffffff;border:1px solid #e9dfce;border-radius:20px;overflow:hidden;">
   <tr><td style="height:6px;background:#ffd400;font-size:1px;line-height:6px;">&nbsp;</td></tr>
   <tr><td align="center" style="background:#fff2ce;padding:28px 20px 22px;">
    <img src="${brand.logo}" alt="${brand.name}" width="${brand.width}" height="${brand.height}" style="display:block;width:${brand.width}px;max-width:100%;height:auto;border:0;">
    <p style="margin:15px 0 0;font-size:11px;font-weight:700;letter-spacing:1.8px;color:#665100;">${brand.label}</p>
   </td></tr>
   <tr><td align="center" style="padding:27px 24px 14px;">
    <h1 style="font-size:27px;line-height:1.22;font-weight:800;letter-spacing:-.7px;margin:0 0 11px;color:#171717;">${title}</h1>
    <p style="font-size:15px;line-height:1.65;margin:0;color:#55514b;">${description}</p>
   </td></tr>
   <tr><td style="padding:8px 24px 0;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#fff6d3;border:1px solid #f5db71;border-radius:15px;"><tr><td align="center" style="padding:20px 10px;">
     <p style="font-size:11px;line-height:16px;letter-spacing:1.4px;font-weight:700;margin:0 0 10px;color:#665100;">YOUR VERIFICATION CODE</p>
     <p style="font-family:Arial,'Segoe UI',sans-serif;font-size:40px;font-weight:800;line-height:1.2;letter-spacing:5px;margin:0;color:#171717;white-space:nowrap;"><span>${code}</span></p>
    </td></tr></table>
    <p style="font-size:13px;text-align:center;line-height:1.5;margin:12px 0 0;color:#55514b;">${copyHint}</p>
   </td></tr>
   <tr><td style="padding:20px 24px 25px;">
    <p style="font-size:13px;line-height:1.6;margin:0 0 16px;color:#55514b;">${expiry}</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-top:1px solid #e9dfce;"><tr><td style="padding-top:16px;">
     <p style="font-size:13px;line-height:1.6;font-weight:700;margin:0 0 5px;color:#171717;">Keep your account secure</p>
     <p style="font-size:12px;line-height:1.6;margin:0;color:#55514b;">${safety}</p>
    </td></tr></table>
   </td></tr>
   <tr><td align="center" style="background:#fffcf3;border-top:1px solid #e9dfce;padding:17px 12px;font-size:12px;line-height:1.5;font-weight:700;color:#514b3d;">ASAN Rides &nbsp;·&nbsp; Every Ride, With Care.</td></tr>
  </table>
  <p style="font-size:11px;line-height:1.5;color:#767069;margin:15px 0 0;">This is an automated security email.</p>
 </td></tr></table>
</body></html>`
 };
}
