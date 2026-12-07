// The one way the kit's Code nodes call out: through retry.js, with the status and attempts kept.
//
// `helpers` is n8n's `this.helpers` inside a Code node (or anything with the same httpRequest).
// Tokens come from n8n's environment by name (authEnv), so they never appear in execution data.
//
// Self-contained apart from retry.js, which build-workflows.mjs inlines alongside it.

import { callWithRetry } from './retry.js';

export function makeCaller(helpers, { base = '', token = '', retry = {} } = {}) {
  const root = String(base || '').replace(/\/+$/, '');
  const caller = {
    retries: 0,
    async call(method, pathOrUrl, body, label) {
      const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : root + pathOrUrl;
      if (!/^https?:\/\//.test(url)) throw new Error(`${label || 'request'}: no base URL configured for ${pathOrUrl}`);
      const headers = token ? { Authorization: 'Bearer ' + token } : {};
      const res = await callWithRetry(
        async () => {
          const r = await helpers.httpRequest({
            method,
            url,
            body,
            json: true,
            headers,
            returnFullResponse: true,
            ignoreHttpStatusErrors: true,
            timeout: 10000,
          });
          return { status: r.statusCode, headers: r.headers, body: r.body };
        },
        { label: label || `${method} ${url}`, ...retry },
      );
      caller.retries += res.attempts - 1;
      return res;
    },
  };
  return caller;
}
