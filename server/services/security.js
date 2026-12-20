// Local-first safety for the Nodus server.
//
// 1. Requests must be addressed to this machine (Host: localhost / 127.0.0.1 /
//    [::1]) and, when a browser sends an Origin, come from such a page. That
//    blocks other websites and DNS-rebinding tricks from driving the server.
//    Set HOST=0.0.0.0 to serve other devices on purpose (add their names to
//    ALLOWED_HOSTS if they use a hostname); there is no login, so only do that
//    on a network you trust.
// 2. API keys are never sent back to the browser: GET /api/config reports only
//    whether each key is set and where it comes from. Keys can come from
//    environment variables, which take precedence over config.json.

const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Top-level config keys that hold secrets, and the environment variable that can supply each. */
const SECRET_ENV = {
  comfyApiKey: 'COMFY_API_KEY',
  bflApiKey: 'BFL_API_KEY',
  tripoApiKey: 'TRIPO_API_KEY',
  geminiApiKey: 'GEMINI_API_KEY',
};
const isSecretKey = (k) => k in SECRET_ENV || /(apikey|token|secret|password)$/i.test(k);
const MASK = '••••••••';

function hostnameOf(value) {
  if (!value) return '';
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function createHostGuard({ bindHost }) {
  const extra = new Set(
    String(process.env.ALLOWED_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const openToNetwork = bindHost === '0.0.0.0' || bindHost === '::';
  const allowedName = (name) => LOCAL_NAMES.has(name) || extra.has(name) || (openToNetwork && (/^[\d.]+$/.test(name) || name.startsWith('[')));

  /** True if a request (HTTP or WebSocket upgrade) may proceed. */
  function allowed(headers, method = 'GET') {
    const host = hostnameOf(headers.host);
    if (!allowedName(host)) return { ok: false, why: `unexpected Host "${headers.host}"` };
    const origin = headers.origin;
    // Browsers send Origin on cross-site requests and on most POSTs; a
    // foreign page must not be able to change settings or start runs.
    if (origin && origin !== 'null') {
      const o = hostnameOf(origin);
      if (!allowedName(o)) return { ok: false, why: `request from another site (${origin})` };
    } else if (origin === 'null' && method !== 'GET') {
      return { ok: false, why: 'request from an opaque origin' };
    }
    return { ok: true };
  }

  const middleware = (req, res, next) => {
    const r = allowed(req.headers, req.method);
    if (r.ok) return next();
    res.status(403).json({ ok: false, error: { code: 'FORBIDDEN_HOST', message: `Blocked: ${r.why}. Nodus only answers this machine by default (see AGENTS.md → Security).` } });
  };
  return { middleware, allowed };
}

/** Config as the browser may see it: secrets replaced by status flags. */
function publicConfig(fileConfig, effective) {
  const out = {};
  const secrets = {};
  for (const [k, v] of Object.entries(effective)) {
    if (isSecretKey(k)) {
      const fromEnv = SECRET_ENV[k] && process.env[SECRET_ENV[k]];
      secrets[k] = { set: Boolean(v), source: fromEnv ? 'env' : v ? 'file' : null };
      out[k] = '';
    } else if (k === 'agent' && v && typeof v === 'object') {
      out.agent = maskAgent(v);
    } else out[k] = v;
  }
  for (const k of Object.keys(SECRET_ENV)) if (!secrets[k]) secrets[k] = { set: false, source: null };
  out.secrets = secrets;
  return out;
}

// MCP server definitions may carry keys in their env blocks.
function maskAgent(agent) {
  const a = JSON.parse(JSON.stringify(agent));
  for (const s of Object.values(a.mcpServers || {})) {
    if (s && s.env && typeof s.env === 'object') for (const k of Object.keys(s.env)) s.env[k] = MASK;
  }
  return a;
}

/**
 * Apply a settings change from the browser to the stored config.
 * Secrets: a non-empty string sets the key, null clears it, '' or the mask leaves it unchanged.
 */
function applyConfigPatch(fileConfig, patch) {
  const next = { ...fileConfig };
  for (const [k, v] of Object.entries(patch || {})) {
    if (k === 'secrets') continue;
    if (isSecretKey(k)) {
      if (v === null) delete next[k];
      else if (typeof v === 'string' && v.trim() && v !== MASK) next[k] = v.trim();
      continue;
    }
    if (k === 'agent' && v && typeof v === 'object') {
      const agent = JSON.parse(JSON.stringify(v));
      const old = fileConfig.agent?.mcpServers || {};
      for (const [name, s] of Object.entries(agent.mcpServers || {})) {
        if (s?.env) for (const [ek, ev] of Object.entries(s.env)) if (ev === MASK) s.env[ek] = old[name]?.env?.[ek] ?? '';
      }
      next.agent = agent;
      continue;
    }
    next[k] = v;
  }
  return next;
}

/** In-memory config = stored config with secrets from the environment taking precedence. */
function effectiveConfig(fileConfig) {
  const out = { ...fileConfig };
  for (const [k, env] of Object.entries(SECRET_ENV)) if (process.env[env]) out[k] = process.env[env];
  return out;
}

module.exports = { createHostGuard, publicConfig, applyConfigPatch, effectiveConfig, SECRET_ENV, MASK };
