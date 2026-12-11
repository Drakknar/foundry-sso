// Talking to Foundry VTT 14 server-side: sessions, the join and setup forms, and its Socket.IO API over a WebSocket
// (Node's built-in client, no library).
import { FOUNDRY, PASSWORD, ADMIN_USERNAME, ADMIN_PASSWORD } from "./config.js";

// Foundry roles (common/constants.mjs USER_ROLES).
export const ROLES = { none: 0, player: 1, trusted: 2, assistant: 3, gamemaster: 4 };
export const ROLE_NAMES = Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [v, k]));
export const GM_ROLE = ROLES.assistant;

// Every call to Foundry gives up after 15 s, so a hung Foundry shows the error page instead of a page that never loads.
export const foundryFetch = (url, options = {}) => fetch(url, { signal: AbortSignal.timeout(15000), ...options });

/**
 * A fresh Foundry session plus the join data. Returns { session, data }, or { noWorld: true } when no world is
 * running (Foundry then answers /join with its "No Active Game" page or a redirect, and getJoinData with {}).
 */
export async function newSession() {
  const session = await bareSession();
  if ( !session ) return { noWorld: true };
  const data = await socketCall(session, "getJoinData");
  return data?.world ? { session, data } : { noWorld: true };
}

/** A fresh Foundry session id; Foundry creates one on any request (null if it redirected without one). */
export async function bareSession() {
  const res = await foundryFetch(`${FOUNDRY}/join`, { redirect: "manual", headers: { "sec-fetch-dest": "document" } });
  await res.arrayBuffer();
  const session = sessionFrom(res);
  if ( !session && !(res.status >= 300 && res.status < 400) ) throw new Error(`Foundry /join gave no session cookie (HTTP ${res.status})`);
  return session;
}

/**
 * The session id Foundry set last. A login can set two: Foundry 14.371 first creates a session for a request whose
 * cookie it doesn't know, then rotates it on login, and only the second one stays valid.
 */
function sessionFrom(res) {
  let session = null;
  for ( const c of res.headers.getSetCookie() ) {
    const m = /^session=([^;]+)/.exec(c);
    if ( m ) session = m[1];
  }
  return session;
}

/** Foundry's /api/status: { active, version, world?, system?, users? }. */
export async function apiStatus() {
  return (await foundryFetch(`${FOUNDRY}/api/status`)).json();
}

/* ----------------------------------------------- Admin ----------------------------------------------- */

/**
 * Foundry's admin login as its /auth form and Return to Setup dialog post it (sessions.mjs authenticateAdmin).
 * externalAdminAuth (login by proxy headers) is not an option here: Foundry 14 turns it off unless it serves TLS
 * itself or listens on a Unix socket, and ours is plain HTTP behind SWAG.
 */
export const adminCredentials = () => ({ adminUsername: ADMIN_USERNAME, adminPassword: ADMIN_PASSWORD });

export const ADMIN_REFUSED = "Foundry refused the admin login. Check FOUNDRY_ADMIN_USERNAME / FOUNDRY_ADMIN_PASSWORD.";

/**
 * Makes a Foundry session administrator: POST /auth, as Foundry's admin form does. Returns the administrator session
 * id when Foundry accepted it (redirect to /setup), null on a wrong login (401) or while a world runs (redirect to
 * /join). Since 14.371 Foundry replaces the session with a new id on a successful login (sessions.mjs, against
 * session fixation) and deletes the old one, so the id to use is the one in its Set-Cookie; a session that already
 * was administrator keeps its id and gets no new cookie.
 */
export async function adminLogin(session) {
  const res = await foundryFetch(`${FOUNDRY}/auth`, {
    method: "POST", redirect: "manual",
    headers: { cookie: `session=${session}`, "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify(adminCredentials())
  });
  await res.arrayBuffer();
  const location = res.headers.get("location");
  const ok = (res.status >= 300) && (res.status < 400) && !!location && /\/setup$/.test(new URL(location, FOUNDRY).pathname);
  return ok ? (sessionFrom(res) || session) : null;
}

/** A fresh administrator session while no world runs. Returns the session id. */
export async function adminSession() {
  const session = await bareSession();
  if ( !session ) throw new Error("Foundry gave no session cookie");
  const admin = await adminLogin(session);
  if ( !admin ) throw new Error(ADMIN_REFUSED);
  return admin;
}

/** POST /setup as administrator, the way Foundry's own setup page does, with the admin login in the body. */
function adminPost(session, body) {
  return foundryFetch(`${FOUNDRY}/setup`, {
    method: "POST", redirect: "manual",
    headers: { cookie: `session=${session}`, "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ ...body, ...adminCredentials() })
  });
}

/** Launches a world, as Foundry's setup page does (it loads in the background). Throws on refusal. */
export async function launchWorld(world) {
  const r = await adminPost(await adminSession(), { action: "launchWorld", world });
  const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if ( !r.ok || data.error ) throw new Error(`Foundry couldn't launch ${world}: ${data.error || `HTTP ${r.status}`}`);
}

/** Return to Setup: shuts the running world down for everyone. Throws on refusal. */
export async function shutdownWorld() {
  const session = await bareSession();
  if ( !session ) throw new Error("Foundry gave no session cookie");
  const r = await adminPost(session, { action: "worldShutdown" });
  await r.arrayBuffer();
  // Success redirects to /setup; a refused login goes back to /join.
  const location = r.headers.get("location") || "";
  if ( !(r.status >= 300 && r.status < 400 && /\/setup$/.test(new URL(location, FOUNDRY).pathname)) ) throw new Error(ADMIN_REFUSED);
}

/** Foundry's worlds and version from the setup data (needs an admin session, so only while no world runs). */
export async function setupWorlds() {
  const data = await socketCall(await adminSession(), "getSetupData");
  if ( !data?.worlds ) throw new Error(ADMIN_REFUSED);
  return { worlds: data.worlds, version: data.release?.version };
}

/** a > b for dotted versions ("14.369" > "13.351"). */
export function newer(a, b) {
  const pa = String(a || "").split(".").map(Number), pb = String(b || "").split(".").map(Number);
  for ( let i = 0; i < Math.max(pa.length, pb.length); i++ ) {
    if ( (pa[i] || 0) !== (pb[i] || 0) ) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

/* ----------------------------------------------- Socket ----------------------------------------------- */

/**
 * Runs fn(call, events) on one Foundry Socket.IO connection over a WebSocket: engine.io open → connect namespace →
 * call(event, ...args) emits with an ack id and waits for its "43<id>[...]" answer. `events` keeps the last payload
 * of each event the server pushed (Foundry sends "session" right after connecting: { userId } when a user is attached).
 *
 * WebSocket only: Foundry's own client never polls, and since 14.371 Foundry no longer completes a long-polling
 * connection (sockets.mjs allowRequest/configureConnection apply WebSocket-only limits to anonymous connections).
 * No Origin header is sent, so Foundry's origin check (browsers only) doesn't apply.
 */
export async function withSocket(session, fn) {
  const ws = new WebSocket(`${FOUNDRY.replace(/^http/, "ws")}/socket.io/?EIO=4&transport=websocket`,
    { headers: { cookie: `session=${session}` } });
  const events = {};
  const acks = new Map();
  let connected = false;
  let failure = null;
  let finished = false;
  let wake = () => {};
  ws.onmessage = ({ data }) => {
    const p = String(data);
    if ( p === "2" ) ws.send("3");                              // engine.io ping → pong
    else if ( p.startsWith("0") ) ws.send("40");                // engine.io open → connect the main namespace
    else if ( p.startsWith("40") ) connected = true;
    else if ( p.startsWith("41") ) failure ??= new Error("Foundry closed the socket (unknown or expired session)");
    else if ( p.startsWith("44") ) failure ??= new Error(`Foundry refused the socket: ${p.slice(2)}`);
    else if ( p.startsWith("43") ) {
      const m = /^43(\d+)/.exec(p);
      if ( m ) acks.set(Number(m[1]), JSON.parse(p.slice(m[0].length))[0]);
    }
    else if ( p.startsWith("42") ) {
      try { const [event, payload] = JSON.parse(p.slice(2)); events[event] = payload; } catch {}
    }
    wake();
  };
  ws.onerror = ws.onclose = () => {
    if ( !finished ) failure ??= new Error(connected ? "Foundry closed the socket" : "Foundry's socket didn't connect");
    wake();
  };
  // Resolves once done() is true; rejects on a socket failure or after `ms` (one waiter at a time: calls are sequential).
  const until = (done, what, ms = 15000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { wake = () => {}; reject(new Error(what)); }, ms);
    wake = () => {
      if ( done() ) { clearTimeout(timer); wake = () => {}; resolve(); }
      else if ( failure ) { clearTimeout(timer); wake = () => {}; reject(failure); }
    };
    wake();
  });
  try {
    await until(() => connected, "Foundry's socket didn't connect");
    // Foundry sends "session" right after the connect; modifyUsers checks it. Older builds may not: don't insist.
    await until(() => "session" in events, "no session event", 2000).catch(e => { if ( e === failure ) throw e; });
    let nextId = 0;
    const call = async (event, ...args) => {
      const id = nextId++;
      ws.send(`42${id}${JSON.stringify([event, ...args])}`);
      await until(() => acks.has(id), `No ${event} answer from Foundry`);
      return acks.get(id);
    };
    return await fn(call, events);
  } finally {
    finished = true;
    // Leave the namespace (Foundry marks the user inactive), then close the transport.
    try { if ( ws.readyState === WebSocket.OPEN ) ws.send("41"); ws.close(); } catch {}
  }
}

/** One socket request ("getJoinData", "getSetupData") on its own connection. */
export const socketCall = (session, event) => withSocket(session, call => call(event));

/* ----------------------------------------------- Users ----------------------------------------------- */

/**
 * Log a Foundry session in as a user. Returns { ok, redirect, session } or { ok: false, error }. Since 14.371 Foundry
 * gives the logged-in user a new session id (Set-Cookie) and deletes the old one: use `session` from here on.
 */
export async function join(session, userId, password) {
  const res = await foundryFetch(`${FOUNDRY}/join`, {
    method: "POST",
    headers: {
      cookie: `session=${session}`,
      "content-type": "application/json",
      // Foundry refuses cross-site POSTs (express.mjs); this server-side call is same-origin by design.
      "sec-fetch-site": "same-origin"
    },
    body: JSON.stringify({ action: "join", userId, password })
  });
  const text = await res.text();
  if ( res.ok ) {
    const data = JSON.parse(text);
    if ( data.status === "success" ) return { ok: true, redirect: data.redirect || "/game", session: sessionFrom(res) || session };
  }
  return { ok: false, error: ERRORS[text] || text || `HTTP ${res.status}` };
}

const ERRORS = {
  "JOIN.ErrorInvalidPassword": "That Foundry user doesn't use the shared password (FOUNDRY_PASSWORD).",
  "USERS.LoginAsGMRequired": "Only a Gamemaster can do that."
};

/** Which of the running world's users accept the shared password (a throwaway login each, no socket). */
export async function checkPasswords() {
  const s = await newSession();
  if ( s.noWorld ) throw new Error("No world is running.");
  const results = [];
  for ( const u of s.data.users ) {
    if ( u.role === ROLES.none ) { results.push({ user: u, ok: null }); continue; }
    const session = await bareSession();
    results.push({ user: u, ok: (await join(session, u._id, PASSWORD)).ok });
  }
  return { world: s.data.world, results };
}

/**
 * Changes User documents in the running world as one of its Gamemasters (logged in with the shared password), the way
 * Foundry's client does: socket "modifyDocument" { type: "User", action, operation }. Returns Foundry's result.
 * The GM shows as connected for the second this takes.
 */
export async function modifyUsers(action, operation) {
  const s = await newSession();
  if ( s.noWorld ) throw new Error("No world is running: Foundry users can only be changed while their world runs.");
  const gms = s.data.users.filter(u => u.role === ROLES.gamemaster);
  let joined = null;
  let session = null;
  for ( const gm of gms ) {
    const r = await join(s.session, gm._id, PASSWORD);
    if ( r.ok ) { joined = gm; session = r.session; break; }
  }
  if ( !joined ) throw new Error("None of this world's Gamemaster users accepts the shared password, so the service can't change users.");
  return withSocket(session, async (call, events) => {
    if ( events.session && !events.session.userId ) throw new Error(`Foundry didn't attach ${joined.name} to the socket.`);
    const r = await call("modifyDocument", { type: "User", action, operation: { modifiedTime: Date.now(), render: true, ...operation } });
    if ( r?.error ) throw new Error(r.error.message || String(r.error));
    return { gm: joined.name, result: r?.result ?? [] };
  });
}
