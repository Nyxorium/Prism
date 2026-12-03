import {verifySignature} from '@atproto/crypto'

export class AuthError extends Error {}

const MAX_LIFETIME_SECONDS = 5 * 60

function b64urlToBytes(input: string): Uint8Array {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/')
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
  const bin = atob(padded)
  return Uint8Array.from(bin, c => c.charCodeAt(0))
}

function parsePart(part: string): Record<string, any> {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(b64urlToBytes(part)))
    if (!parsed || typeof parsed !== 'object') throw new Error()
    return parsed
  } catch {
    throw new AuthError('Malformed token')
  }
}

const PLC_RE = /^did:plc:[a-z2-7]{24}$/
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i
const IPV4_RE = /^\d+(\.\d+)+$/

async function fetchDidDoc(did: string): Promise<Record<string, any>> {
  let url: string
  if (did.startsWith('did:plc:')) {
    if (!PLC_RE.test(did)) throw new AuthError('Invalid DID')
    url = `https://plc.directory/${did}`
  } else if (did.startsWith('did:web:')) {
    const host = did.slice('did:web:'.length)
    if (!HOST_RE.test(host) || IPV4_RE.test(host)) {
      throw new AuthError('Invalid DID')
    }
    url = `https://${host}/.well-known/did.json`
  } else {
    throw new AuthError('Unsupported DID method')
  }

  let res: Response
  try {
    res = await fetch(url, {
      headers: {Accept: 'application/did+ld+json, application/json'},
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    throw new AuthError('Could not resolve DID')
  }
  if (!res.ok) throw new AuthError('Could not resolve DID')

  const doc = (await res.json()) as Record<string, any>
  if (doc.id !== did) throw new AuthError('DID document mismatch')
  return doc
}

async function getSigningKey(did: string): Promise<string> {
  const doc = await fetchDidDoc(did)
  const methods: any[] = Array.isArray(doc.verificationMethod)
    ? doc.verificationMethod
    : []
  const vm = methods.find(
    m => m?.id === `${did}#atproto` || m?.id === '#atproto',
  )
  if (
    !vm ||
    vm.type !== 'Multikey' ||
    typeof vm.publicKeyMultibase !== 'string'
  ) {
    throw new AuthError('No signing key found')
  }
  return `did:key:${vm.publicKeyMultibase}`
}

export async function verifyServiceJwt(
  token: unknown,
  expected: {aud: string; lxm: string},
): Promise<string> {
  if (typeof token !== 'string') throw new AuthError('Missing token')
  const parts = token.split('.')
  if (parts.length !== 3) throw new AuthError('Malformed token')

  const header = parsePart(parts[0])
  const payload = parsePart(parts[1])

  if (header.alg !== 'ES256K' && header.alg !== 'ES256') {
    throw new AuthError('Unsupported algorithm')
  }

  const now = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== 'number' || now > payload.exp) {
    throw new AuthError('Token expired')
  }
  if (payload.exp - now > MAX_LIFETIME_SECONDS) {
    throw new AuthError('Token lifetime too long')
  }
  if (payload.aud !== expected.aud) throw new AuthError('Wrong audience')
  if (payload.lxm !== expected.lxm) throw new AuthError('Wrong method')
  if (typeof payload.iss !== 'string') throw new AuthError('Missing issuer')

  const didKey = await getSigningKey(payload.iss)

  const msgBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  let sigBytes: Uint8Array
  try {
    sigBytes = b64urlToBytes(parts[2])
  } catch {
    throw new AuthError('Malformed token')
  }

  const valid = await verifySignature(didKey, msgBytes, sigBytes, {
    jwtAlg: header.alg,
    allowMalleableSig: true,
  })
  if (!valid) throw new AuthError('Bad signature')

  return payload.iss
}