// Thin fetch wrapper for the REST API. The session cookie is httpOnly, so it is sent
// automatically and is never visible to JavaScript.

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(method, url, body) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your connection.');
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty or non-JSON body */
  }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Request failed (${res.status})`);
  return data;
}

export const api = {
  me: () => request('GET', '/api/me'),
  login: (username, password) => request('POST', '/api/login', { username, password }),
  register: (username, password) => request('POST', '/api/register', { username, password }),
  logout: () => request('POST', '/api/logout', {}),
  history: (limit = 50) => request('GET', `/api/history?limit=${limit}`),
  turn: () => request('GET', '/api/turn'),
};
