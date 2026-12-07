import http from 'node:http';
import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import { WebSocketServer } from 'ws';
import {
  ensureUser, getState, patchState, getCampaign, saveCampaign, addLeads, listLeads,
  clearPending, resetQueue, runnerDb, wasSent, recordSent, legacyContactUncertain,
} from './store.js';
import {
  getInstagram, startRunner, pauseRunner, resumeRunner, stopRunner, resetCycle, resumeAll,
  configureMuseLegacyGuard, legacyStartBlock, legacyStateForMuse,
} from './runner.js';
import { museConfig } from './muse-config.js';
import { createMuseStore, createMuseCredentials } from './muse-core.js';
import { installMuseRoutes } from './muse-routes.js';
import { rateLimit } from './request-limit.js';

const app = express();
app.disable('x-powered-by');
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const port = Number(process.env.PORT || 8787);
const appId = process.env.BASE44_APP_ID;
const secret = process.env.JWT_SECRET;
const issuer = 'directspeed-runner';
const base44Server = process.env.BASE44_SERVER_URL || 'https://direct-speed-cloud.base44.app';
if (!appId || !secret) throw new Error('BASE44_APP_ID e JWT_SECRET são obrigatórios.');

const sockets = new Map();
const bearer = req => /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') || '')?.[1];
const validUserId = id => typeof id === 'string' && id.trim() === id && id.length > 0 && id.length <= 200;

function sign(user) {
  return jwt.sign({ sub: user.id, email: user.email }, secret, {
    algorithm: 'HS256', expiresIn: '30d', issuer, audience: appId,
  });
}

function verify(token, muse = false) {
  const restrictions = muse ? { issuer, audience: appId, maxAge: '8h' } : {};
  const claims = jwt.verify(token, secret, { algorithms: ['HS256'], ...restrictions });
  if (!validUserId(claims?.sub) || !Number.isFinite(claims.exp)) throw new Error('Sessão inválida.');
  return claims;
}

function authenticate(muse = false) {
  return (req, res, next) => {
    let claims;
    try {
      claims = verify(bearer(req), muse);
    } catch {
      return res.status(401).json({ error: 'Sessão do Runner inválida.' });
    }
    req.user = { id: claims.sub, email: typeof claims.email === 'string' ? claims.email : '' };
    ensureUser(req.user);
    next();
  };
}

function broadcast(userId) {
  const data = JSON.stringify({ type: 'state', data: getState(userId) });
  for (const ws of sockets.get(userId) || []) {
    if (ws.readyState === 1) ws.send(data);
  }
}

const config = museConfig();
const origins = (process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
const store = config && createMuseStore(runnerDb, {
  ...config,
  legacyWasSent: wasSent,
  legacyContactUncertain,
  legacyState: legacyStateForMuse,
  legacyRecordSent: recordSent,
});
const credentials = config && createMuseCredentials(runnerDb, config);
if (config) configureMuseLegacyGuard({
  owner: config.owner, hasLegacyBlock: store.hasLegacyBlock, hasLegacyConflict: store.hasLegacyConflict,
});
installMuseRoutes(app, { config, uiOrigins: config?.origins || origins, store, credentials, ownerAuth: authenticate(true) });

const auth = authenticate();
app.use((req, res, next) => {
  const origin = req.get('Origin');
  if (origin && origins.length && !origins.includes(origin)) {
    return res.status(403).json({ error: 'Origem não permitida.' });
  }
  next();
}, cors({ origin: origins.length ? origins : true }));
app.use(express.json({ limit: '2mb' }));

app.get('/health', (_req, res) => res.json({ ok: true, service: 'directspeed-runner', version: '0.1.0' }));
app.post('/api/auth/exchange', rateLimit({ limit: 30 }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = bearer(req);
  if (!token) return res.status(401).json({ error: 'Token Base44 ausente.' });
  let user;
  try {
    const sessionEndpoint = new URL(`/api/apps/${encodeURIComponent(appId)}/entities/User/me`, base44Server);
    const session = await fetch(sessionEndpoint, {
      headers: { Authorization: `Bearer ${token}`, 'X-App-Id': appId, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!session.ok) {
      await session.body?.cancel();
      return res.status(401).json({ error: 'Não foi possível validar sua conta DirectSpeed.' });
    }
    user = await session.json();
    if (!validUserId(user?.id)) throw new Error('Conta inválida.');
  } catch {
    return res.status(401).json({ error: 'Não foi possível validar sua conta DirectSpeed.' });
  }
  ensureUser(user);
  res.json({ token: sign(user), user: { id: user.id, email: user.email } });
});
app.get('/api/state',auth,(q,r)=>r.json(getState(q.user.id)));
app.get('/api/campaign',auth,(q,r)=>r.json(getCampaign(q.user.id)));
app.put('/api/campaign',auth,(q,r)=>{const out=saveCampaign(q.user.id,q.body||{});broadcast(q.user.id);r.json(out);});
app.get('/api/leads',auth,(q,r)=>r.json({items:listLeads(q.user.id,{status:q.query.status,limit:q.query.limit,offset:q.query.offset}),state:getState(q.user.id)}));
app.post('/api/leads',auth,(q,r)=>{const raw=Array.isArray(q.body?.usernames)?q.body.usernames:[];const items=[...new Set(raw.map(x=>String(x).trim().replace(/^@/,'').toLowerCase()).filter(x=>/^[a-z0-9._]{1,30}$/.test(x)))];const added=addLeads(q.user.id,items);broadcast(q.user.id);r.json({added,state:getState(q.user.id)});});
app.delete('/api/leads/pending',auth,(q,r)=>{const removed=clearPending(q.user.id);broadcast(q.user.id);r.json({removed});});
app.post('/api/leads/reset',auth,(q,r)=>{resetQueue(q.user.id);broadcast(q.user.id);r.json({ok:true});});
app.post('/api/instagram/login',auth,async(q,r)=>{try{patchState(q.user.id,{status:'starting',session_state:'login_required'});const result=await getInstagram(q.user.id).login(String(q.body?.username||''),String(q.body?.password||''));patchState(q.user.id,{status:'online',session_state:result.state,instagram_username:result.state==='connected'?String(q.body.username):null,last_error:null});broadcast(q.user.id);r.json(result);}catch(e){patchState(q.user.id,{status:'error',last_error:e.message});broadcast(q.user.id);r.status(400).json({error:e.message});}});
app.post('/api/instagram/2fa',auth,async(q,r)=>{try{const ig=getInstagram(q.user.id);const result=await ig.submitTwoFactor(String(q.body?.code||''));const patch={status:'online',session_state:result.state,last_error:null};if(result.state==='connected'&&ig.lastUsername)patch.instagram_username=ig.lastUsername;patchState(q.user.id,patch);broadcast(q.user.id);r.json(result);}catch(e){r.status(400).json({error:e.message});}});
app.get('/api/instagram/status',auth,async(q,r)=>{const result=await getInstagram(q.user.id).inspectLogin();patchState(q.user.id,{status:'online',session_state:result.state});broadcast(q.user.id);r.json(result);});
// Diagnóstico: mostra a tela real do Chromium na nuvem (login, código, checkpoint).
app.get('/api/instagram/screenshot',auth,async(q,r)=>{try{const shot=await getInstagram(q.user.id).screenshot();const state=await getInstagram(q.user.id).inspectLogin();r.json({...shot,state:state.state});}catch(e){r.status(500).json({error:e.message});}});
function controlWithLegacyGuard(req, res, run) {
  const userId = req.user.id;
  const blocked = legacyStartBlock(userId);
  if (blocked) return res.status(409).json({ error: blocked });
  Promise.resolve(run(userId, broadcast)).catch(() => {
    patchState(userId, { current_state: 'erro', last_error: 'Falha ao iniciar o Runner.' });
    broadcast(userId);
  });
  res.json({ ok: true });
}
app.post('/api/control/start', auth, (req, res) => controlWithLegacyGuard(req, res, startRunner));
app.post('/api/control/pause',auth,(q,r)=>{pauseRunner(q.user.id);broadcast(q.user.id);r.json({ok:true});});
app.post('/api/control/resume', auth, (req, res) => controlWithLegacyGuard(req, res, resumeRunner));
app.post('/api/control/stop',auth,(q,r)=>{stopRunner(q.user.id);broadcast(q.user.id);r.json({ok:true});});
app.post('/api/control/reset-cycle',auth,(q,r)=>{resetCycle(q.user.id);broadcast(q.user.id);r.json({ok:true});});
wss.on('connection',(ws,req)=>{try{const u=new URL(req.url,'http://localhost');const p=verify(u.searchParams.get('token'));const id=p.sub;if(!sockets.has(id))sockets.set(id,new Set());sockets.get(id).add(ws);ensureUser({id,email:p.email});ws.send(JSON.stringify({type:'state',data:getState(id)}));ws.on('close',()=>sockets.get(id)?.delete(ws));}catch{ws.close(1008,'unauthorized');}});
server.listen(port,()=>{console.log(`DirectSpeed Runner ouvindo em :${server.address().port}`);const retomadas=resumeAll(broadcast);if(retomadas)console.log(`Retomando ${retomadas} fila(s) interrompida(s) pelo reinício.`);});
