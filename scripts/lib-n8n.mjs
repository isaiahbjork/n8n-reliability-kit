// A small client for n8n's own REST API (the one the editor uses), shared by the scripts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function readEnv() {
  const out = {};
  for (const f of ['.env.example', '.env']) {
    const p = path.join(root, f);
    if (!fs.existsSync(p)) continue;
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && m[1] !== 'ANTHROPIC_API_KEY') out[m[1]] = m[2].trim();
    }
  }
  return out;
}

export async function connect({ base = process.env.N8N_URL || `http://localhost:${process.env.N8N_PORT || 45678}` } = {}) {
  const env = readEnv();
  const email = process.env.N8N_OWNER_EMAIL || env.N8N_OWNER_EMAIL;
  const password = process.env.N8N_OWNER_PASSWORD || env.N8N_OWNER_PASSWORD;
  let cookie = '';
  async function api(method, p, body) {
    const r = await fetch(base + '/rest' + p, {
      method,
      headers: { 'content-type': 'application/json', 'browser-id': 'relkit-scripts', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${t.slice(0, 400)}`);
    return t ? JSON.parse(t).data : null;
  }
  // /healthz answers before the REST API is mounted; wait for the API itself.
  let settings;
  for (let i = 0; ; i++) {
    try {
      settings = await api('GET', '/settings');
      break;
    } catch (e) {
      if (i >= 60) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (settings?.userManagement?.showSetupOnFirstLoad) {
    await api('POST', '/owner/setup', { email, firstName: 'Kit', lastName: 'Owner', password });
  }
  // n8n rate-limits logins; wait it out instead of failing a long script at the start.
  for (let i = 0; ; i++) {
    try {
      await api('POST', '/login', { emailOrLdapLoginId: email, password });
      break;
    } catch (e) {
      if (!/-> 429/.test(e.message) || i >= 12) throw e;
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
  const projects = await api('GET', '/projects/my-projects');
  const project = projects.find((p) => p.type === 'personal');
  return { api, base, project, cookie: () => cookie };
}

// n8n stores run data "flatted": strings inside objects are indexes into one array.
export function unflatten(text) {
  const arr = JSON.parse(text);
  const memo = new Map();
  const rev = (i) => {
    if (memo.has(i)) return memo.get(i);
    const v = arr[i];
    if (v === null || typeof v !== 'object') return v;
    const out = Array.isArray(v) ? [] : {};
    memo.set(i, out);
    for (const [k, x] of Object.entries(v)) out[k] = typeof x === 'string' ? rev(+x) : x;
    return out;
  };
  return rev(0);
}

export async function tables(n8n) {
  const res = await n8n.api('GET', `/projects/${n8n.project.id}/data-tables?take=100`);
  return res.data ?? res;
}

export async function rows(n8n, tableName) {
  const t = (await tables(n8n)).find((x) => x.name === tableName);
  if (!t) throw new Error(`no data table named ${tableName}`);
  // The API returns at most 250 rows per page whatever `take` asks for, so page by `count`.
  const out = [];
  for (let skip = 0; ; ) {
    const page = await n8n.api('GET', `/projects/${n8n.project.id}/data-tables/${t.id}/rows?take=250&skip=${skip}`);
    out.push(...page.data);
    skip += page.data.length;
    if (!page.data.length || skip >= page.count) break;
  }
  return out;
}
