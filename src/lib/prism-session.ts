export const SESSION_KEY = 'pridelabeller:session'

export interface StoredSession {
  handle: string
  pdsUrl: string
  did: string
  accessJwt: string
  refreshJwt: string
}

export class SessionExpiredError extends Error {
  constructor() {
    super('Session expired. Please sign in again.')
  }
}

class TokenExpiredError extends Error {}

const base = (pdsUrl: string) => pdsUrl.replace(/\/$/, '')

export function loadStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    return raw ? (JSON.parse(raw) as StoredSession) : null
  } catch {
    return null
  }
}

function saveStoredSession(s: StoredSession) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(s))
}

export function clearStoredSession() {
  localStorage.removeItem(SESSION_KEY)
}

async function readJson(res: Response): Promise<Record<string, any>> {
  try {
    return (await res.json()) as Record<string, any>
  } catch {
    return {}
  }
}

export async function createSession(
  pdsUrl: string,
  identifier: string,
  appPassword: string,
): Promise<StoredSession> {
  let res: Response
  try {
    res = await fetch(`${base(pdsUrl)}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({identifier, password: appPassword}),
    })
  } catch {
    throw new Error(
      "Couldn't reach your PDS. Check the URL in Advanced settings and try again.",
    )
  }

  if (!res.ok) {
    if (res.status === 401 || res.status === 400) {
      throw new Error(
        "Invalid credentials. If your account isn't on Bluesky, make sure to set your provider under Advanced.",
      )
    }
    throw new Error('Something went wrong signing in. Please try again.')
  }

  const data = await readJson(res)
  const session: StoredSession = {
    handle: data.handle ?? identifier,
    pdsUrl,
    did: data.did,
    accessJwt: data.accessJwt,
    refreshJwt: data.refreshJwt,
  }
  saveStoredSession(session)
  return session
}

let refreshing: Promise<StoredSession> | null = null

function refreshSession(stored: StoredSession): Promise<StoredSession> {
  if (refreshing) return refreshing
  refreshing = (async () => {
    let res: Response
    try {
      res = await fetch(
        `${base(stored.pdsUrl)}/xrpc/com.atproto.server.refreshSession`,
        {
          method: 'POST',
          headers: {Authorization: `Bearer ${stored.refreshJwt}`},
        },
      )
    } catch {
      throw new Error("Couldn't reach your PDS. Please try again.")
    }
    if (!res.ok) throw new SessionExpiredError()
    const data = await readJson(res)
    const next: StoredSession = {
      ...stored,
      accessJwt: data.accessJwt,
      refreshJwt: data.refreshJwt,
    }
    saveStoredSession(next)
    return next
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}

async function mintServiceJwt(stored: StoredSession): Promise<string> {
  const LABELLER_DID = 'did:plc:zqd356xnvxea3v4wmrg7emwa'
  const params = new URLSearchParams({
    aud: LABELLER_DID,
    lxm: 'app.prism.label',
    exp: String(Math.floor(Date.now() / 1000) + 55),
  })

  let res: Response
  try {
    res = await fetch(
      `${base(stored.pdsUrl)}/xrpc/com.atproto.server.getServiceAuth?${params}`,
      {headers: {Authorization: `Bearer ${stored.accessJwt}`}},
    )
  } catch {
    throw new Error("Couldn't reach your PDS. Please try again.")
  }

  if (!res.ok) {
    const data = await readJson(res)
    if (
      res.status === 401 ||
      data.error === 'ExpiredToken' ||
      data.error === 'InvalidToken'
    ) {
      throw new TokenExpiredError()
    }
    throw new Error(
      data.message ?? 'Something went wrong signing in. Please try again.',
    )
  }

  const data = await readJson(res)
  return data.token as string
}

export async function getServiceJwt(): Promise<string> {
  const stored = loadStoredSession()
  if (!stored) throw new SessionExpiredError()

  try {
    return await mintServiceJwt(stored)
  } catch (err) {
    if (!(err instanceof TokenExpiredError)) throw err
    const refreshed = await refreshSession(stored)
    try {
      return await mintServiceJwt(refreshed)
    } catch (err2) {
      if (err2 instanceof TokenExpiredError) throw new SessionExpiredError()
      throw err2
    }
  }
}

export async function callPrism<T = Record<string, any>>(
  path: '/api/label' | '/api/labels',
  body: Record<string, unknown> = {},
): Promise<T> {
  const serviceJwt = await getServiceJwt()
  const res = await fetch(path, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({serviceJwt, ...body}),
  })
  const data = await readJson(res)
  if (!res.ok) {
    if (res.status === 401) throw new SessionExpiredError()
    throw new Error(data.error ?? 'Something went wrong. Please try again.')
  }
  return data as T
}

export function signOut() {
  const stored = loadStoredSession()
  clearStoredSession()
  if (stored) {
    fetch(`${base(stored.pdsUrl)}/xrpc/com.atproto.server.deleteSession`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${stored.refreshJwt}`},
    }).catch(() => {})
  }
}