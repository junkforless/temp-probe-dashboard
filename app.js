'use strict';
const $=id=>document.getElementById(id);
const keys=['a','b','c','d','e','f','g','h'];
const colors=['#3e91ff','#ff5e57','#83baff','#d6a6ff','#ff7694','#e6db65','#a4df75','#e5edf2'];
const legacyProbeCount=4, statsPerProbe=3;
let client=null, topic='', connection='idle', live=null, meta={}, retained=new Map(), recent=new Map(), generation=0, demo=false;
const finite=v=>typeof v==='number'&&Number.isFinite(v), epoch=()=>Math.floor(Date.now()/1000);
// Presentation settings are independent from connection credentials.
const rawSettings=window.TEMP_PROBE_DASHBOARD||{};
const rawTrend=rawSettings.trend||{};
const numeric=(v,fallback,min,max)=>finite(v)&&v>=min&&v<=max?v:fallback;
const hexColor=(v,fallback)=>typeof v==='string'&&/^#[0-9a-f]{6}$/i.test(v)?v:fallback;
const settings={
 decimals:[0,1,2].includes(rawSettings.temperatureDecimals)?rawSettings.temperatureDecimals:0,
 graphHours:[1,6,24,168].includes(rawSettings.defaultGraphHours)?rawSettings.defaultGraphHours:6,
 showMqttSettings:rawSettings.showMqttSettings!==false,
 visible:keys.map((key,index)=>index<legacyProbeCount?rawSettings.probes?.[key]!==false:rawSettings.probes?.[key]===true),
 trend:{
  enabled:rawTrend.enabled!==false,
  window:numeric(rawTrend.windowMinutes,15,1,1440)*60,
  stable:numeric(rawTrend.stableThreshold,1,0.01,1000),
  rapid:numeric(rawTrend.rapidThreshold,5,0.01,1000),
  showChange:rawTrend.showTemperatureChange!==false,
  warming:hexColor(rawTrend.warmingColor,'#EF6464'),
  cooling:hexColor(rawTrend.coolingColor,'#64A5FF'),
  neutral:hexColor(rawTrend.stableColor,'#9CA3AF')
 }
};
if(settings.trend.rapid<=settings.trend.stable)settings.trend.rapid=settings.trend.stable+4;
function quality(r){
 if(!finite(r))return null;
 const percent=Math.round(Math.max(0,Math.min(100,2*(r+100))));
 return {percent,bars:percent===0?0:Math.ceil(percent/25),color:percent>50?'#60d4b8':percent>25?'#ffbd70':'#ef6464'};
}
function freshness(){
 const now=epoch(),age=live?.ep?now-live.ep:null,staleAfter=Math.max(10,Number($('stale').value)||60);
 const old=age!==null&&(age>staleAfter||age< -120),noTime=!!live&&age===null;
 if(demo)return {label:'Sample data',tone:'good',valid:!!live,age};
 if(connection==='connecting')return {label:'Connecting…',tone:'warn',valid:false,age};
 if(connection!=='connected')return {label:connection==='offline'?'Disconnected':'Not connected',tone:'bad',valid:false,age};
 if(old)return {label:'Stale data',tone:'bad',valid:false,age};
 if(noTime)return {label:'Time unknown',tone:'warn',valid:false,age};
 return {label:live?'Online':'Connected · no data',tone:live?'good':'warn',valid:!!live,age};
}
function ageText(age){
 if(age<0)return age>=-120?'just now':'(device timestamp is ahead)';
 if(age<60)return age+'s ago';
 if(age<3600)return Math.floor(age/60)+'m '+(age%60)+'s ago';
 if(age<86400)return Math.floor(age/3600)+'h '+Math.floor(age%3600/60)+'m ago';
 return Math.floor(age/86400)+'d ago';
}
// Use retained average samples, not rounded live values. The row epoch is
// the start of the aggregation bucket; use its end as the measurement time.
function trendData(){
 const sample=finite(meta.sample)&&meta.sample>0?meta.sample:300,now=epoch(),window=settings.trend.window;
 const rows=new Map();
 for(const chunk of retained.values())for(const r of chunk){
  const t=r[0]+sample;if(t<=now+2&&t>=now-window-2*sample)rows.set(t,r);
 }
 return {sample,now,rows:[...rows].sort((a,b)=>a[0]-b[0])};
}
function trendFor(i,data){
 if(!settings.trend.enabled||!data||!finite(live?.values[i])||meta.avg===false)return null;
 const {sample,now,rows}=data,window=settings.trend.window;
 const averageIndex=1+i*statsPerProbe;
 const points=rows.filter(([,r])=>finite(r[averageIndex])).map(([t,r])=>[t,r[averageIndex]]);
 if(points.length<3)return null;
 const end=points.at(-1)[0];if(now-end>sample*1.5)return null;
 const selected=points.filter(([t])=>t>=end-window);
 const span=end-selected[0][0];
 if(selected.length<3||span<window*2/3)return null;
 for(let j=1;j<selected.length;j++)if(selected[j][0]-selected[j-1][0]>sample*1.5)return null;
 // Linear least-squares trend, expressed as estimated change over the window.
 const origin=selected[0][0];let sx=0,sy=0,sxx=0,sxy=0;
 for(const [t,y] of selected){const x=t-origin;sx+=x;sy+=y;sxx+=x*x;sxy+=x*y;}
 const n=selected.length,den=n*sxx-sx*sx;if(den<=0)return null;
 const change=(n*sxy-sx*sy)/den*window;
 const a=Math.abs(change),t=settings.trend,stable=a<t.stable,rapid=a>=t.rapid;
 const arrow=stable?'→':change>0?(rapid?'↑':'↗'):(rapid?'↓':'↘');
 const label=stable?'Stable':change>0?(rapid?'Rapid warming':'Warming'):(rapid?'Rapid cooling':'Cooling');
 const color=stable?t.neutral:change>0?t.warming:t.cooling;
 const rounded=Math.round(a*10)/10;
 const amount=(change>0&&rounded>0?'+':change<0&&rounded>0?'−':'')+rounded.toFixed(rounded%1===0?0:1)+'°F';
 const minutes=window/60;
 return {arrow,label,color,info:stable?'Stable':amount+' over '+minutes+' min',change};
}

const el=(tag,value,cls)=>{const x=document.createElement(tag);x.textContent=value;if(cls)x.className=cls;return x;};
function name(i){const n=meta.names?.[keys[i]];return typeof n==='string'&&n?n:'Probe '+keys[i].toUpperCase();}
function temp(v){return finite(v)?v.toFixed(settings.decimals)+'°F':'—';}
function parseLive(o){
 if(!o||typeof o!=='object'||!keys.some(k=>Object.hasOwn(o,k)))return false;
 live={id:typeof o.id==='string'?o.id:'TempProbe',ep:finite(o.ep)?o.ep:null,r:finite(o.r)?o.r:null,values:keys.map(k=>finite(o[k])?o[k]:null)};
 if(live.ep&&live.ep<=epoch()+120){recent.set(live.ep,live.values);if(recent.size>10000)recent.delete(recent.keys().next().value);}
 return true;
}
function parseHistory(t,o){
 if(o?.v!==1||!finite(o.start)||!Number.isInteger(o.chunk)||!Number.isInteger(o.chunks)||o.chunk<0||o.chunk>=o.chunks||o.chunks>90||o.scale!==10||!Array.isArray(o.rows)||o.rows.length>4)return false;
 const rows=[];
 const latest=epoch()+120;
 for(const row of o.rows){
  if(!Array.isArray(row))continue;
  const slots=(row.length-1)/statsPerProbe, timestamp=row[0];
  if(!Number.isInteger(slots)||slots<legacyProbeCount||slots>keys.length||
     !Number.isInteger(timestamp)||timestamp<o.start||timestamp>o.start+21600||timestamp>latest)continue;
  rows.push(row.map((value,index)=>index===0?value:finite(value)?value/o.scale:null));
 }
 retained.set(t,rows);if(retained.size>20000)retained.delete(retained.keys().next().value);return true;
}
function ingest(t,p){
 try{if(p.length>65536)return false;const o=JSON.parse(p);if(t===topic)return parseLive(o);if(t===topic+'/meta'){if(o?.v!==1)return false;meta=o;return true;}if(t.startsWith(topic+'/history/'))return parseHistory(t,o);return false;}catch{return false;}
}
function render(){
 const f=freshness();
 $('status').textContent=f.label;$('status').className='status '+f.tone;
 $('device').textContent=live?'TempProbe • '+live.id:'TempProbe • Waiting for device';
 $('last').textContent=f.age===null?(live?'No device timestamp':'No sample received'):'Last reading '+ageText(f.age);
 $('last').title=live?.ep?new Date(live.ep*1000).toLocaleString():'';
 const q=quality(live?.r);$('rssi').textContent=q?q.percent+'%':'—';
 $('wifiSignal').title=q?(live.r+' dBm · Estimated Wi-Fi signal quality · '+q.bars+' of 4 bars'+(f.valid?'':' · Last known')):'No signal reading';
 $('wifiSignal').style.setProperty('--wifi-color',q?.color||'#48535c');
 Array.from($('wifiBars').children).forEach((bar,i)=>bar.className=q&&i<q.bars?'active':'');
 $('rev').textContent=finite(meta.rev)?String(meta.rev):'—';
 $('error').hidden=!$('error').textContent;
 $('readings').replaceChildren();$('readings').className='grid'+(settings.visible.filter(Boolean).length===1?' single-probe':'');
 const td=f.valid&&settings.trend.enabled?trendData():null;
 keys.forEach((k,i)=>{
  if(!settings.visible[i])return;
  const value=live?.values[i],card=el('div','','reading'+(!f.valid&&finite(value)?' stale':''));
  card.style.setProperty('--color',colors[i]);card.append(el('small',name(i)));
  const row=el('div','','reading-value');row.append(el('strong',temp(value)));
  const tr=trendFor(i,td);
  if(tr){
   const arrow=el('span',tr.arrow,'trend-arrow');arrow.style.color=tr.color;arrow.title=tr.label;arrow.setAttribute('aria-label',tr.label);row.append(arrow);
  }
  card.append(row);
  if(tr&&settings.trend.showChange){const info=el('div',tr.info,'trend-info');info.style.color=tr.color;card.append(info);}
  $('readings').append(card);
 });
 $('deltas').replaceChildren();
 if(Array.isArray(meta.delta))for(const d of meta.delta.slice(0,6)){
  let i=keys.indexOf(d.from),j=keys.indexOf(d.subtract);if(i<0||j<0||!settings.visible[i]||!settings.visible[j])continue;
  let a=live?.values[i],b=live?.values[j],value=finite(a)&&finite(b)?a-b:null;
  $('deltas').append(el('div',String(d.name||'Delta')+': '+temp(value),'delta'+(!f.valid&&finite(value)?' stale':'')));
 }
 $('legend').replaceChildren();keys.forEach((k,i)=>{if(!settings.visible[i])return;let x=el('span','● '+name(i));x.style.color=colors[i];$('legend').append(x);});
}
function series(){
 const now=epoch(),start=now-(Number($('period').value)||settings.graphHours)*3600,stat=Number($('stat').value)||0,earliest=now-Math.min(30,Math.max(1,Number(meta.days)||7))*86400,points=new Map();
 for(const rows of retained.values())for(const r of rows)if(r[0]>=Math.max(start,earliest)&&r[0]<=now+120)points.set(r[0],keys.map((_,i)=>r[1+i*statsPerProbe+stat]??null));
 if(stat===0)for(const [ep,v]of recent)if(ep>=start&&ep<=now+120)points.set(ep,v);
 return {start,end:now,points:[...points].sort((a,b)=>a[0]-b[0])};
}
function draw(){
 const c=$('chart'),box=c.getBoundingClientRect(),ratio=Math.min(2,window.devicePixelRatio||1),w=Math.max(1,box.width),h=Math.max(1,box.height);c.width=w*ratio;c.height=h*ratio;
 const ctx=c.getContext('2d');ctx.scale(ratio,ratio);const {start,end,points}=series(), values=points.flatMap(p=>p[1].filter((v,i)=>settings.visible[i]&&finite(v)));
 const left=45,top=14,right=w-12,bottom=h-30;
 if(!values.length||right<=left){ctx.fillStyle='#97abb6';ctx.font='14px system-ui';ctx.fillText(settings.visible.some(Boolean)?'Waiting for temperature history':'No probes selected',16,h/2);return;}
 let lo=Math.floor((values.reduce((a,b)=>Math.min(a,b),Infinity)-2)/5)*5,hi=Math.ceil((values.reduce((a,b)=>Math.max(a,b),-Infinity)+2)/5)*5;if(hi<=lo)hi=lo+5;
 const x=t=>left+(t-start)/(end-start)*(right-left),y=v=>bottom-(v-lo)/(hi-lo)*(bottom-top);
 ctx.font='11px system-ui';ctx.strokeStyle='#30434e';ctx.fillStyle='#97abb6';
 for(let i=0;i<=4;i++){let v=lo+(hi-lo)*i/4,yy=y(v);ctx.beginPath();ctx.moveTo(left,yy);ctx.lineTo(right,yy);ctx.stroke();ctx.fillText(v.toFixed(0),4,yy+4);}
 for(let i=0;i<4;i++){let t=start+(end-start)*i/3,xx=x(t);const label=new Date(t*1000).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});ctx.fillText(label,Math.min(right-44,Math.max(left,xx-12)),h-9);}
 ctx.save();ctx.beginPath();ctx.rect(left,top,right-left,bottom-top);ctx.clip();
 keys.forEach((k,i)=>{if(!settings.visible[i])return;ctx.strokeStyle=colors[i];ctx.fillStyle=colors[i];ctx.lineWidth=1.7;ctx.beginPath();let last=null;for(const [t,v]of points){if(!finite(v[i])){last=null;continue;}if(last===null||t-last>Math.max(60,(Number(meta.sample)||300)*3))ctx.moveTo(x(t),y(v[i]));else ctx.lineTo(x(t),y(v[i]));last=t;}ctx.stroke();for(const [t,v]of points)if(finite(v[i])){ctx.beginPath();ctx.arc(x(t),y(v[i]),1.5,0,Math.PI*2);ctx.fill();}});ctx.restore();
}
function refresh(){render();draw();}
function stop(){generation++;if(client){client.end(true);client=null;}connection='idle';demo=false;}
function clearData(){live=null;meta={};retained.clear();recent.clear();}
function loadMqtt(){
 if(window.mqtt)return Promise.resolve(window.mqtt);
 return new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='mqtt.min.js';script.onload=()=>window.mqtt?resolve(window.mqtt):reject(new Error('MQTT library not found'));script.onerror=()=>reject(new Error('MQTT library missing. Follow Dashboard README to install local mqtt.min.js.'));document.head.append(script);});
}
$('connect').onclick=async()=>{
 $('error').textContent='';stop();clearData();const ticket=generation;
 try{
  const u=new URL($('url').value.trim());if(u.protocol!=='wss:'||u.username||u.password||u.hash)throw new Error('Use a secure wss:// MQTT URL without embedded credentials.');
  topic=$('topic').value.trim();if(!topic||/[#+\x00]/.test(topic))throw new Error('Enter one publish topic, without wildcards.');
  connection='connecting';refresh();const mqtt=await loadMqtt();if(ticket!==generation)return;
  client=mqtt.connect(u.href,{username:$('user').value||undefined,password:$('password').value||undefined,clientId:'tpview-'+crypto.getRandomValues(new Uint32Array(2)).join(''),clean:true,connectTimeout:10000,reconnectPeriod:5000});
  client.on('connect',()=>{if(ticket!==generation)return;connection='connected';$('error').textContent='';client.subscribe([topic,topic+'/meta',topic+'/history/#'],{qos:0},err=>{if(err)$('error').textContent='Subscription failed. Check read-only topic permissions.';});$('settings').open=false;refresh();});
  client.on('message',(t,p)=>{if(ticket===generation)ingest(t,p.toString());});
  client.on('offline',()=>{if(ticket!==generation)return;connection='offline';refresh();});
  client.on('reconnect',()=>{if(ticket!==generation)return;connection='connecting';refresh();});
  client.on('error',()=>{if(ticket!==generation)return;$('error').textContent='MQTT connection error. Check WebSocket endpoint and permissions.';connection='offline';refresh();});
 }catch(e){$('error').textContent=e.message;connection='offline';refresh();}
};
$('disconnect').onclick=()=>{stop();$('password').value='';refresh();};
$('demo').onclick=()=>{
 stop();clearData();demo=true;topic='demo/01';
 const now=epoch();
 meta={v:1,rev:2026121601,names:{a:'Boiler supply',b:'Boiler return',c:'Storage',d:'Outside'},delta:[{name:'Boiler ΔT',from:'a',subtract:'b'}],sample:300,days:7};
 const profiles=[[144,15,14],[120,11,14],[90,3,40],[28,4,22],[110,7,20],[105,5,24],[80,4,35],[68,2,30]];
 const readingsAt=step=>profiles.map(([base,variation,period])=>base+variation*Math.sin(step/period));
 for(let i=288;i>=0;i--)recent.set(now-i*300,readingsAt(i));
 // Demo-only completed aggregate rows for trend arrows.
 for(let j=1;j<=8;j++){
  const ep=now-j*300,v=readingsAt(j);
  retained.set('demo/'+j,[[ep,...v.flatMap(x=>[x,x-1,x+1])]]);
 }
 parseLive({id:'03',a:144.2,b:119.9,c:90.2,d:28.3,e:110,f:105,g:80,h:68,r:-69,ep:now});
 $('settings').open=false;refresh();
};
$('settings').hidden=!settings.showMqttSettings;$('period').value=String(settings.graphHours);
$('period').onchange=draw;$('stat').onchange=draw;new ResizeObserver(draw).observe($('chart'));setInterval(refresh,1000);refresh();

// Explicit opt-in, browser-local login persistence.
const loginKey='TempProbe.dashboard.login.v1';
const loginFields=['url','topic','user','password','stale'];
$('saveLogin').onclick=()=>{
 try {
  const u=new URL($('url').value.trim());
  if(u.protocol!=='wss:'||u.username||u.password||u.hash)throw new Error('Enter a valid secure WebSocket URL.');
  if(!$('topic').value.trim()||/[#+\x00]/.test($('topic').value))throw new Error('Enter a valid publish topic.');
  const saved=Object.fromEntries(loginFields.map(k=>[k,$(k).value]));
  saved.autoConnect=$('autoConnect').checked;
  localStorage.setItem(loginKey,JSON.stringify(saved));
  $('saveStatus').textContent=window.TEMP_PROBE_CONNECTION?.enabled===true?'Login saved on this browser. connection.js takes priority on refresh.':'Login saved on this browser.';
 }catch(e){$('saveStatus').textContent='Could not save login: '+e.message;}
};
$('forgetLogin').onclick=()=>{
 try{localStorage.removeItem(loginKey);stop();$('password').value='';$('autoConnect').checked=false;$('saveStatus').textContent=window.TEMP_PROBE_CONNECTION?.enabled===true?'Saved browser login removed. connection.js will still load on refresh.':'Saved login removed.';refresh();}
 catch(e){$('saveStatus').textContent='Could not remove saved login: '+e.message;}
};
function loadInitialLogin(){
 // An explicitly enabled deployment file takes priority over browser-saved settings.
 const cfg=window.TEMP_PROBE_CONNECTION;
 if(cfg&&cfg.enabled===true){
  for(const k of ['url','topic','password'])if(typeof cfg[k]==='string')$(k).value=cfg[k];
  if(typeof cfg.username==='string')$('user').value=cfg.username;
  if(Number.isFinite(cfg.stale)&&cfg.stale>=10&&cfg.stale<=86400)$('stale').value=String(cfg.stale);
  $('autoConnect').checked=cfg.autoConnect===true;
  const placeholder=$('user').value==='YOUR_READ_ONLY_USERNAME'||$('password').value==='YOUR_READ_ONLY_PASSWORD';
  if(placeholder){
   if($('user').value==='YOUR_READ_ONLY_USERNAME')$('user').value='';
   if($('password').value==='YOUR_READ_ONLY_PASSWORD')$('password').value='';
   $('saveStatus').textContent='Edit connection.js on the web server to set the MQTT login.';if(!settings.showMqttSettings)$('error').textContent='Dashboard connection is not configured.';
   return;
  }
  $('saveStatus').textContent='Connection loaded from connection.js (server defaults override saved browser login).';
  if(cfg.autoConnect===true)$('connect').click();
  else if(!settings.showMqttSettings)$('error').textContent='Automatic connection is disabled. Enable autoConnect in connection.js or show MQTT settings.';
  return;
 }
 try{
  const saved=JSON.parse(localStorage.getItem(loginKey)||'null');
  if(saved&&typeof saved==='object'){
   for(const k of loginFields)if(typeof saved[k]==='string')$(k).value=saved[k];
   $('autoConnect').checked=saved.autoConnect===true;
   $('saveStatus').textContent='Saved login loaded from this browser.';
   if(saved.autoConnect===true)$('connect').click();
  }
 }catch(e){$('saveStatus').textContent='Saved login unavailable in this browser.';}
}
loadInitialLogin();
