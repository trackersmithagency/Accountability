'use strict';
/* Agency Activity Tracker v2 — multi-user server
   Node + Express + SQLite. Run: npm install && npm start */
const express = require('express');
const { DatabaseSync } = require('node:sqlite'); // built-in (Node 22.5+), no compile step
const crypto = require('crypto');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'tracker.db');
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL;');

/* ================= SCHEMA ================= */
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'agent',          -- 'admin' | 'agent'
  level INTEGER NOT NULL DEFAULT 80,           -- commission level 80..130
  level_effective TEXT NOT NULL,               -- date current level took effect
  active INTEGER NOT NULL DEFAULT 1,
  created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS entries(
  user_id INTEGER NOT NULL, date TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(user_id, date)
);
CREATE TABLE IF NOT EXISTS goals(user_id INTEGER PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS placed(
  user_id INTEGER NOT NULL, month TEXT NOT NULL,   -- YYYY-MM, net placed premium
  premium REAL NOT NULL DEFAULT 0, apps INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id, month)
);
CREATE TABLE IF NOT EXISTS promotions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL, date TEXT NOT NULL,
  from_level INTEGER, to_level INTEGER, type TEXT, approved_by INTEGER
);
CREATE TABLE IF NOT EXISTS celebrations(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL, date TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

/* ================= DEFAULT SETTINGS ================= */
const DEFAULT_SETTINGS = {
  leadTypes: ['Direct Mail','Facebook','Referral','Aged','Telemarketed','Policyholder/Orphan'],
  platforms: ['Facebook','Instagram','TikTok','LinkedIn','X / Twitter','YouTube'],
  weights: {dials:1,contacts:2,apptSet:5,apptKept:10,apps:25,apv:2,leads:0,posts:2,intSched:5,intComp:15,offers:25,enroll:25,rtw:100},
  // Pro Track (personal Net Placed Premium). months = consecutive qualifying months.
  // sling = Slingshot alternative (1 month, higher volume) for the first three raises.
  promoTable: [
    {level:85,  vol:2500,  months:2, sling:{vol:5000,  months:1}},
    {level:90,  vol:5000,  months:2, sling:{vol:7500,  months:1}},
    {level:95,  vol:10000, months:2, sling:{vol:12500, months:1}},
    {level:100, vol:15000, months:2},
    {level:105, vol:20000, months:2},
    {level:110, vol:25000, months:2},
    {level:115, vol:30000, months:2},
    {level:120, vol:35000, months:2},
    {level:125, vol:45000, months:3}
    // 130 is Owner Track ($225k agency volume + 45 writers) — handled manually.
  ],
  guardrails: [
    '$150+ Paid Premium Per Lead in each qualifying month',
    '60% 90-day rolling net placed average',
    'Max $7,500 credit per sale respected',
    'No more than 50% of premium from a single downline leg',
    'No outstanding debt to SFG or direct upline'
  ]
};
function getSettings(){
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(k);
    out[k] = row ? JSON.parse(row.value) : structuredClone(DEFAULT_SETTINGS[k]);
  }
  return out;
}
function putSetting(k, v){
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(k, JSON.stringify(v));
}

/* ================= METRICS / DATES ================= */
const PROD = [
  {k:'dials',l:'Dials'},{k:'contacts',l:'Contacts'},{k:'apptSet',l:'Appts Set'},
  {k:'apptKept',l:'Appts Kept'},{k:'apps',l:'Apps Written'},{k:'apv',l:'APV Written',money:true},
  {k:'leads',l:'Leads Received',derived:true}
];
const REC = [
  {k:'posts',l:'Social Posts',derived:true},{k:'intSched',l:'Interviews Scheduled'},
  {k:'intComp',l:'Interviews Completed'},{k:'offers',l:'Offers Accepted'},
  {k:'enroll',l:'License Enrollments'},{k:'rtw',l:'RTWs'}
];
const ALL = [...PROD, ...REC];
const ML = {}; ALL.forEach(m => ML[m.k] = m);

const d2s = d => { const x = new Date(d); return x.getFullYear()+'-'+String(x.getMonth()+1).padStart(2,'0')+'-'+String(x.getDate()).padStart(2,'0'); };
const today = () => d2s(new Date());
function monday(ds){ const d = new Date(ds+'T12:00:00'); const dow=(d.getDay()+6)%7; d.setDate(d.getDate()-dow); return d2s(d); }
function addDays(ds,n){ const d = new Date(ds+'T12:00:00'); d.setDate(d.getDate()+n); return d2s(d); }
function paceFrac(ds){ const d = new Date(ds+'T12:00:00'); const dow=(d.getDay()+6)%7; return Math.min(dow+1,5)/5; }
const monthOf = ds => ds.slice(0,7);
function nextMonth(ym){ let [y,m] = ym.split('-').map(Number); m++; if(m>12){m=1;y++;} return y+'-'+String(m).padStart(2,'0'); }
function isBizDay(ds){ const d = new Date(ds+'T12:00:00').getDay(); return d>=1 && d<=5; }
function nextBizDay(ds){ let n = addDays(ds,1); while(!isBizDay(n)) n = addDays(n,1); return n; }

function entryVal(e,k){
  if(!e) return 0;
  if(k==='leads') return Object.values(e.leadsByType||{}).reduce((a,b)=>a+(+b||0),0);
  if(k==='posts') return Object.values(e.postsByPlatform||{}).reduce((a,b)=>a+(+b||0),0);
  return +e[k]||0;
}
function userEntries(uid){ // {date: entryObj} sorted access via Object.keys().sort()
  const rows = db.prepare('SELECT date,data FROM entries WHERE user_id=?').all(uid);
  const out = {}; rows.forEach(r => out[r.date] = JSON.parse(r.data)); return out;
}
function sumRange(ent, from, to, k){
  let t = 0; for(const ds in ent){ if(ds>=from && ds<=to) t += entryVal(ent[ds],k); } return t;
}
function sumWeek(ent, ds, k){ const m = monday(ds); return sumRange(ent, m, addDays(m,6), k); }
function sumMonth(ent, ym, k){ return sumRange(ent, ym+'-01', ym+'-31', k); }
function userGoals(uid){ const r = db.prepare('SELECT data FROM goals WHERE user_id=?').get(uid); return r?JSON.parse(r.data):{}; }
function points(ent, from, to, weights){
  let p = 0;
  ALL.forEach(m => {
    const v = sumRange(ent, from, to, m.k);
    if(m.k==='apv') p += Math.floor(v/100)*(+weights.apv||0);
    else p += v*(+weights[m.k]||0);
  });
  return p;
}
function metricStatus(actual, goal, frac){
  if(!goal) return null;
  const exp = goal*frac; if(exp<=0) return 'on';
  const r = actual/exp; return r>=1?'on':(r>=0.7?'close':'off');
}

/* ================= BADGES & PRs ================= */
const DIAL_TIERS = [100,250,500,750,1000];
const STREAK_TIERS = [5,10,20];
function firstDay(ent, test){ for(const ds of Object.keys(ent).sort()){ if(test(ent[ds], ds)) return ds; } return null; }
function bizStreakDate(ent, n){
  const days = Object.keys(ent).sort().filter(isBizDay);
  if(!days.length) return null;
  let run = 1; if(n<=1) return days[0];
  for(let i=1;i<days.length;i++){
    run = (nextBizDay(days[i-1])===days[i]) ? run+1 : 1;
    if(run>=n) return days[i];
  }
  return null;
}
function firstWeekHit(ent, k, target){
  const seen = new Set();
  for(const ds of Object.keys(ent).sort()){
    const m = monday(ds); if(seen.has(m)) continue; seen.add(m);
    if(sumRange(ent, m, addDays(m,6), k) >= target) return m;
  }
  return null;
}
function onTrackWeekStreak(ent, goals, n){
  const gk = Object.keys(goals).filter(k=>+goals[k]>0);
  if(!gk.length) return null;
  const weeks = [...new Set(Object.keys(ent).map(monday))].sort().filter(m => m < monday(today()));
  let run = 0;
  for(let i=0;i<weeks.length;i++){
    const hit = gk.every(k => sumRange(ent, weeks[i], addDays(weeks[i],6), k) >= +goals[k]);
    if(hit){ run = (i>0 && addDays(weeks[i-1],7)===weeks[i]) ? run+1 : 1; if(run>=n) return weeks[i]; }
    else run = 0;
  }
  return null;
}
function badgeDefs(settings){
  const B = [];
  DIAL_TIERS.forEach(t => B.push({
    id:'dial'+t, ic: t>=1000?'👑':t>=750?'💎':t>=500?'🚀':t>=250?'⚡':'💯',
    nm: t+' Dial Day', ds:`${t}+ dials in a single day`,
    fn:(ent)=>firstDay(ent, e=>entryVal(e,'dials')>=t)
  }));
  STREAK_TIERS.forEach(t => B.push({
    id:'streak'+t, ic: t>=20?'🌋':t>=10?'🔥':'✨', nm:t+'-Day Streak',
    ds:`Activity logged ${t} business days in a row`,
    fn:(ent)=>bizStreakDate(ent,t)
  }));
  B.push(
    {id:'closer', ic:'📝', nm:'Closer', ds:'5+ apps written in one week', fn:(ent)=>firstWeekHit(ent,'apps',5)},
    {id:'tenk', ic:'💰', nm:'10K Week', ds:'$10,000+ APV written in one week', fn:(ent)=>firstWeekHit(ent,'apv',10000)},
    {id:'butterfly', ic:'🦋', nm:'Social Butterfly', ds:'Posted on 3+ platforms in one day',
      fn:(ent)=>firstDay(ent, e=>Object.values(e.postsByPlatform||{}).filter(v=>+v>0).length>=3)},
    {id:'recruiter', ic:'🤝', nm:'Recruiter', ds:'First offer accepted', fn:(ent)=>firstDay(ent,e=>entryVal(e,'offers')>0)},
    {id:'rainmaker', ic:'🏆', nm:'Rainmaker', ds:'First RTW (fully contracted agent)', fn:(ent)=>firstDay(ent,e=>entryVal(e,'rtw')>0)},
    {id:'metronome', ic:'🎯', nm:'Metronome', ds:'4 consecutive weeks hitting every goal', fn:(ent,goals)=>onTrackWeekStreak(ent,goals,4)},
    {id:'perfect', ic:'⭐', nm:'Perfect Week', ds:'Hit every weekly goal in a completed week', fn:(ent,goals)=>onTrackWeekStreak(ent,goals,1)}
  );
  return B;
}
function userBadges(uid, settings){
  const ent = userEntries(uid), goals = userGoals(uid);
  return badgeDefs(settings).map(b => ({id:b.id, ic:b.ic, nm:b.nm, ds:b.ds, date:b.fn(ent,goals)}));
}
const PR_METRICS = ['dials','contacts','apptSet','apptKept','apps','apv','leads','posts','intComp'];
function bestDay(ent, k, excludeDate){
  let best = 0, date = null;
  for(const ds in ent){ if(ds===excludeDate) continue; const v = entryVal(ent[ds],k); if(v>best){best=v;date=ds;} }
  return {best, date};
}
function personalRecords(ent){
  return PR_METRICS.map(k => { const b = bestDay(ent,k,null); return {metric:k, label:ML[k].l, money:!!ML[k].money, best:b.best, date:b.date}; })
    .filter(r => r.best > 0);
}

/* ================= PROMOTIONS (Pro Track + Slingshot) ================= */
function placedMap(uid){
  const out = {};
  db.prepare('SELECT month,premium,apps FROM placed WHERE user_id=?').all(uid)
    .forEach(r => out[r.month] = {premium:+r.premium, apps:+r.apps});
  return out;
}
function promoStatus(user, settings){
  const table = settings.promoTable || [];
  const next = (+user.level) + 5;
  const row = table.find(r => +r.level === next);
  if(!row) return {nextLevel:null, note: user.level>=130 ? 'Top contract level reached.' : `Level ${next} is not on the Pro Track table (130 requires Owner Track — handled manually).`};
  const placed = placedMap(user.id);
  const startYM = monthOf(user.level_effective || user.created || today());
  const months = Object.keys(placed).filter(m => m >= startYM).sort();
  // best & current consecutive runs of months meeting the standard target
  let bestRun = 0, run = 0, prevM = null, qualMonths = [], runMonths = [];
  for(const m of months){
    const hit = placed[m].premium >= row.vol;
    if(hit){ run = (prevM && nextMonth(prevM)===m && run>0) ? run+1 : 1;
      runMonths = run===1 ? [m] : [...runMonths, m]; }
    else { run = 0; runMonths = []; }
    if(run > bestRun){ bestRun = run; qualMonths = [...runMonths]; }
    prevM = m;
  }
  // current run = consecutive hits ending at the latest recorded month
  let currentRun = 0;
  for(let i=months.length-1;i>=0;i--){
    const m = months[i];
    if(placed[m].premium >= row.vol && (currentRun===0 || nextMonth(m)===months[i+1])) currentRun++;
    else break;
  }
  const standardMet = bestRun >= row.months;
  let slingMet = false, slingMonth = null;
  if(row.sling){
    for(const m of months){ if(placed[m].premium >= row.sling.vol){ slingMet = true; slingMonth = m; break; } }
  }
  return {
    nextLevel: next, target: row.vol, monthsRequired: row.months,
    sling: row.sling || null, startYM,
    monthly: months.map(m => ({month:m, premium:placed[m].premium, hit:placed[m].premium>=row.vol, slingHit:row.sling?placed[m].premium>=row.sling.vol:false})),
    bestRun, currentRun, qualMonths,
    eligible: standardMet || slingMet,
    via: slingMet && !standardMet ? 'slingshot' : (standardMet ? 'standard' : null),
    slingMonth
  };
}

/* ================= AUTH ================= */
function hashPass(pw, salt){ return crypto.scryptSync(pw, salt, 32).toString('hex'); }
function createUser({name,email,password,role='agent',level=80,effective}){
  const salt = crypto.randomBytes(12).toString('hex');
  return db.prepare(`INSERT INTO users(name,email,pass_hash,salt,role,level,level_effective,active,created)
    VALUES(?,?,?,?,?,?,?,1,?)`)
    .run(name, email.toLowerCase().trim(), hashPass(password,salt), salt, role, level, effective||today(), today());
}
function auth(req,res,next){
  const tok = (req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('sid='));
  if(tok){
    const row = db.prepare(`SELECT u.* FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token=?`).get(tok.slice(4));
    if(row && row.active){ req.user = row; return next(); }
  }
  res.status(401).json({error:'Not logged in'});
}
function admin(req,res,next){ if(req.user.role!=='admin') return res.status(403).json({error:'Admin only'}); next(); }
function targetUid(req){ // admins may act on behalf of an agent via ?userId / body.userId
  const q = req.query.userId || (req.body && req.body.userId);
  if(q && req.user.role==='admin') return +q;
  return req.user.id;
}

/* seed admin on first run */
if(!db.prepare(`SELECT id FROM users WHERE role='admin'`).get()){
  const email = process.env.ADMIN_EMAIL || 'brad@smithagency.us';
  const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(4).toString('hex');
  createUser({name:'Admin', email, password:pw, role:'admin', level:130});
  console.log('\n================ FIRST RUN ================');
  console.log(`Admin account created → ${email}`);
  console.log(`Temporary password   → ${pw}`);
  console.log('Log in and change it under My Account.');
  console.log('===========================================\n');
}

/* ================= APP ================= */
const app = express();
app.use(express.json({limit:'2mb'}));
app.use(express.static(path.join(__dirname,'public')));

app.post('/api/login',(req,res)=>{
  const {email,password} = req.body||{};
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(String(email||'').toLowerCase().trim());
  if(!u || !u.active || hashPass(String(password||''), u.salt) !== u.pass_hash)
    return res.status(401).json({error:'Invalid email or password'});
  const tok = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO tokens(token,user_id,created) VALUES(?,?,?)').run(tok,u.id,today());
  res.setHeader('Set-Cookie',`sid=${tok}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json({id:u.id,name:u.name,email:u.email,role:u.role,level:u.level});
});
app.post('/api/logout',auth,(req,res)=>{
  const tok=(req.headers.cookie||'').match(/sid=([a-f0-9]+)/);
  if(tok) db.prepare('DELETE FROM tokens WHERE token=?').run(tok[1]);
  res.setHeader('Set-Cookie','sid=; Path=/; Max-Age=0'); res.json({ok:true});
});
app.put('/api/me/password',auth,(req,res)=>{
  const {oldPassword,newPassword} = req.body||{};
  if(hashPass(String(oldPassword||''),req.user.salt)!==req.user.pass_hash) return res.status(400).json({error:'Current password is incorrect'});
  if(String(newPassword||'').length<6) return res.status(400).json({error:'New password must be 6+ characters'});
  const salt = crypto.randomBytes(12).toString('hex');
  db.prepare('UPDATE users SET pass_hash=?,salt=? WHERE id=?').run(hashPass(newPassword,salt),salt,req.user.id);
  res.json({ok:true});
});

/* ---- profile / dashboard ---- */
function userSummary(u, settings){
  const ent = userEntries(u.id), goals = userGoals(u.id);
  const frac = paceFrac(today()), m = monday(today()), wkEnd = addDays(m,6);
  const week = {};
  ALL.forEach(mm => week[mm.k] = sumRange(ent,m,wkEnd,mm.k));
  const goalStatus = Object.keys(goals).filter(k=>+goals[k]>0).map(k=>({
    metric:k, label:ML[k].l, money:!!ML[k].money, actual:week[k]||0, goal:+goals[k],
    status:metricStatus(week[k]||0,+goals[k],frac)
  }));
  const badges = userBadges(u.id, settings);
  return {
    id:u.id, name:u.name, level:u.level, levelEffective:u.level_effective,
    week, goalStatus, paceFrac:frac, weekStart:m,
    points:points(ent,m,wkEnd,settings.weights),
    badgeCount:badges.filter(b=>b.date).length
  };
}
app.get('/api/me',auth,(req,res)=>{
  const settings = getSettings();
  const u = req.user;
  const ent = userEntries(u.id);
  res.json({
    user:{id:u.id,name:u.name,email:u.email,role:u.role,level:u.level,levelEffective:u.level_effective},
    summary:userSummary(u,settings),
    goals:userGoals(u.id),
    badges:userBadges(u.id,settings),
    prs:personalRecords(ent),
    promo:promoStatus(u,settings),
    promotions:db.prepare('SELECT date,from_level,to_level,type FROM promotions WHERE user_id=? ORDER BY date').all(u.id),
    placed:db.prepare('SELECT month,premium,apps FROM placed WHERE user_id=? ORDER BY month DESC').all(u.id),
    settings:{leadTypes:settings.leadTypes,platforms:settings.platforms}
  });
});

/* ---- entries ---- */
app.get('/api/entries',auth,(req,res)=>{
  const uid = targetUid(req);
  const {from='0000',to='9999'} = req.query;
  const rows = db.prepare('SELECT date,data FROM entries WHERE user_id=? AND date>=? AND date<=? ORDER BY date').all(uid,from,to);
  res.json(rows.map(r=>({date:r.date,data:JSON.parse(r.data)})));
});
app.post('/api/entry',auth,(req,res)=>{
  const uid = targetUid(req);
  const {date,data} = req.body||{};
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date||'') || typeof data!=='object') return res.status(400).json({error:'Bad payload'});
  const settings = getSettings();
  const goals = userGoals(uid);
  const before = userEntries(uid);
  const beforeBadges = badgeDefs(settings).map(b=>({id:b.id,date:b.fn(before,goals)}));
  const prevBest = {}; PR_METRICS.forEach(k => prevBest[k] = bestDay(before,k,date));
  const priorDays = Object.keys(before).filter(d=>d!==date).length;

  db.prepare(`INSERT INTO entries(user_id,date,data) VALUES(?,?,?)
    ON CONFLICT(user_id,date) DO UPDATE SET data=excluded.data`).run(uid,date,JSON.stringify(data));

  const after = userEntries(uid);
  const celebrations = [];
  const userRow = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
  badgeDefs(settings).forEach((b,i)=>{
    const now = b.fn(after,goals);
    if(now && !beforeBadges[i].date)
      celebrations.push({kind:'badge', text:`${b.ic} ${userRow.name} earned the "${b.nm}" badge — ${b.ds}!`});
  });
  if(priorDays>=5){
    PR_METRICS.forEach(k=>{
      const v = entryVal(after[date],k);
      if(prevBest[k].best>0 && v>prevBest[k].best)
        celebrations.push({kind:'pr', text:`🎉 NEW PERSONAL RECORD! ${userRow.name} just hit ${ML[k].money?'$'+v.toLocaleString():v.toLocaleString()} ${ML[k].l} in one day (previous best: ${ML[k].money?'$'+prevBest[k].best.toLocaleString():prevBest[k].best.toLocaleString()})`});
    });
  }
  const ins = db.prepare('INSERT INTO celebrations(user_id,date,kind,text) VALUES(?,?,?,?)');
  celebrations.forEach(c=>ins.run(uid,date,c.kind,c.text));
  res.json({ok:true, celebrations});
});
app.delete('/api/entry',auth,(req,res)=>{
  const uid = targetUid(req);
  db.prepare('DELETE FROM entries WHERE user_id=? AND date=?').run(uid,req.query.date);
  res.json({ok:true});
});

/* ---- goals ---- */
app.get('/api/goals',auth,(req,res)=>res.json(userGoals(targetUid(req))));
app.put('/api/goals',auth,(req,res)=>{
  const uid = targetUid(req);
  db.prepare('INSERT INTO goals(user_id,data) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data')
    .run(uid,JSON.stringify(req.body.goals||{}));
  res.json({ok:true});
});

/* ---- leaderboard & feed (all logged-in users) ---- */
app.get('/api/leaderboard',auth,(req,res)=>{
  const settings = getSettings();
  const t = today(); let from,to,label;
  switch(req.query.period){
    case 'lastweek': from=addDays(monday(t),-7); to=addDays(monday(t),-1); label='Last Week'; break;
    case 'month': from=monthOf(t)+'-01'; to=monthOf(t)+'-31'; label='This Month'; break;
    case 'all': from='0000'; to='9999'; label='All Time'; break;
    default: from=monday(t); to=addDays(monday(t),6); label='This Week';
  }
  const users = db.prepare(`SELECT * FROM users WHERE active=1 AND role='agent'`).all();
  const rows = users.map(u=>{
    const ent = userEntries(u.id);
    const r = {id:u.id,name:u.name,level:u.level,points:points(ent,from,to,settings.weights),
      badgeCount:userBadges(u.id,settings).filter(b=>b.date).length};
    ['dials','apptKept','apps','apv','intComp','rtw'].forEach(k=>r[k]=sumRange(ent,from,to,k));
    return r;
  }).sort((a,b)=>b.points-a.points);
  res.json({label,rows});
});
app.get('/api/feed',auth,(req,res)=>{
  res.json(db.prepare(`SELECT c.id,c.date,c.kind,c.text,u.name FROM celebrations c JOIN users u ON u.id=c.user_id
    ORDER BY c.id DESC LIMIT 40`).all());
});

/* ---- admin: agents ---- */
app.get('/api/agents',auth,admin,(req,res)=>{
  const settings = getSettings();
  const users = db.prepare(`SELECT * FROM users WHERE role='agent' ORDER BY name`).all();
  res.json(users.map(u=>({
    ...userSummary(u,settings), email:u.email, active:!!u.active,
    promo:promoStatus(u,settings)
  })));
});
app.post('/api/agents',auth,admin,(req,res)=>{
  const {name,email,password,level=80,effective} = req.body||{};
  if(!name||!email||!password) return res.status(400).json({error:'name, email, password required'});
  if(db.prepare('SELECT id FROM users WHERE email=?').get(String(email).toLowerCase().trim()))
    return res.status(400).json({error:'Email already exists'});
  const info = createUser({name,email,password,level:+level||80,effective});
  res.json({ok:true,id:info.lastInsertRowid});
});
app.patch('/api/agents/:id',auth,admin,(req,res)=>{
  const u = db.prepare(`SELECT * FROM users WHERE id=? AND role='agent'`).get(+req.params.id);
  if(!u) return res.status(404).json({error:'Not found'});
  const {name,level,effective,active,password} = req.body||{};
  if(name!==undefined) db.prepare('UPDATE users SET name=? WHERE id=?').run(name,u.id);
  if(level!==undefined) db.prepare('UPDATE users SET level=?, level_effective=? WHERE id=?').run(+level, effective||today(), u.id);
  if(active!==undefined) db.prepare('UPDATE users SET active=? WHERE id=?').run(active?1:0,u.id);
  if(password){ const salt=crypto.randomBytes(12).toString('hex');
    db.prepare('UPDATE users SET pass_hash=?,salt=? WHERE id=?').run(hashPass(password,salt),salt,u.id); }
  res.json({ok:true});
});

/* ---- admin: placed business ---- */
app.get('/api/placed',auth,admin,(req,res)=>{
  res.json(db.prepare(`SELECT p.user_id,u.name,p.month,p.premium,p.apps FROM placed p JOIN users u ON u.id=p.user_id ORDER BY p.month DESC,u.name`).all());
});
app.post('/api/placed',auth,admin,(req,res)=>{
  const rows = req.body.rows||[];
  const up = db.prepare(`INSERT INTO placed(user_id,month,premium,apps) VALUES(?,?,?,?)
    ON CONFLICT(user_id,month) DO UPDATE SET premium=excluded.premium,apps=excluded.apps`);
  let ok=0; const skipped=[];
  rows.forEach(r=>{
    let u = null;
    if(r.userId) u = db.prepare('SELECT id FROM users WHERE id=?').get(+r.userId);
    if(!u && r.email) u = db.prepare('SELECT id FROM users WHERE email=?').get(String(r.email).toLowerCase().trim());
    if(!u && r.name) u = db.prepare('SELECT id FROM users WHERE lower(name)=?').get(String(r.name).toLowerCase().trim());
    const m = String(r.month||'').match(/^(\d{4})-(\d{1,2})/);
    if(!u || !m){ skipped.push(r.name||r.email||'?'); return; }
    up.run(u.id, m[1]+'-'+m[2].padStart(2,'0'), +String(r.premium).replace(/[$,]/g,'')||0, +r.apps||0); ok++;
  });
  res.json({ok,skipped});
});
app.delete('/api/placed',auth,admin,(req,res)=>{
  db.prepare('DELETE FROM placed WHERE user_id=? AND month=?').run(+req.query.userId,req.query.month);
  res.json({ok:true});
});

/* ---- admin: promotions ---- */
app.get('/api/promotions',auth,admin,(req,res)=>{
  const settings = getSettings();
  const users = db.prepare(`SELECT * FROM users WHERE role='agent' AND active=1`).all();
  const pending = users.map(u=>({id:u.id,name:u.name,level:u.level,promo:promoStatus(u,settings)}))
    .filter(x=>x.promo.eligible);
  const history = db.prepare(`SELECT p.*,u.name FROM promotions p JOIN users u ON u.id=p.user_id ORDER BY p.date DESC LIMIT 50`).all();
  res.json({pending, history, guardrails:settings.guardrails});
});
app.post('/api/promotions/approve',auth,admin,(req,res)=>{
  const settings = getSettings();
  const u = db.prepare(`SELECT * FROM users WHERE id=? AND role='agent'`).get(+req.body.userId);
  if(!u) return res.status(404).json({error:'Not found'});
  const st = promoStatus(u,settings);
  if(!st.eligible) return res.status(400).json({error:'Agent has not met the requirements'});
  db.prepare('UPDATE users SET level=?, level_effective=? WHERE id=?').run(st.nextLevel, today(), u.id);
  db.prepare('INSERT INTO promotions(user_id,date,from_level,to_level,type,approved_by) VALUES(?,?,?,?,?,?)')
    .run(u.id,today(),u.level,st.nextLevel,st.via,req.user.id);
  const txt = `🚀 PROMOTION! ${u.name} just advanced to the ${st.nextLevel}% contract level${st.via==='slingshot'?' via SLINGSHOT':''}! Congratulations!`;
  db.prepare('INSERT INTO celebrations(user_id,date,kind,text) VALUES(?,?,?,?)').run(u.id,today(),'promotion',txt);
  res.json({ok:true, text:txt});
});

/* ---- settings ---- */
app.get('/api/settings',auth,(req,res)=>{
  const s = getSettings();
  if(req.user.role!=='admin') return res.json({leadTypes:s.leadTypes,platforms:s.platforms});
  res.json(s);
});
app.put('/api/settings',auth,admin,(req,res)=>{
  for(const k of Object.keys(DEFAULT_SETTINGS)) if(req.body[k]!==undefined) putSetting(k,req.body[k]);
  res.json({ok:true});
});

/* ---- reports ---- */
app.get('/api/report',auth,(req,res)=>{
  const uid = targetUid(req);
  const ym = req.query.month || monthOf(today());
  const ent = userEntries(uid);
  const written = sumMonth(ent,ym,'apv'), apps = sumMonth(ent,ym,'apps');
  const placed = db.prepare('SELECT premium,apps FROM placed WHERE user_id=? AND month=?').get(uid,ym) || {premium:0,apps:0};
  const totals = {}; ALL.forEach(m=>totals[m.k]=sumMonth(ent,ym,m.k));
  res.json({month:ym, totals, writtenApv:written, writtenApps:apps,
    placedPremium:placed.premium, placedApps:placed.apps,
    placementRate: written>0 ? placed.premium/written : null});
});

app.listen(PORT,()=>console.log(`Agency Activity Tracker running → http://localhost:${PORT}`));
