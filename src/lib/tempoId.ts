import { Accounts } from 'accounts'
import { DurableObject, Sessions as Sessions_ } from 'accounts/cloudflare'
import { backend } from 'accounts/plugins'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { AbiFunction, Address, PublicKey, Secp256k1 } from 'ox'
import { z } from 'zod'
import * as AccessKey from '#/lib/accessKey.ts'
import * as Tempo from '#/lib/tempo.ts'
import * as DB from '#db/client.ts'

// Holds each Tempo ID session in its own Durable Object, so concurrent requests of a session share
// one refresh, and the refresh token and access key never reach the browser.
export const Sessions = DurableObject.sessions((env: Env) => ({
  // A preview signs in as its own app, whose client ID is its origin, with no client secret.
  clientSecret: URL.canParse(env.TEMPO_ID_CLIENT_ID) ? undefined : env.TEMPO_ID_CLIENT_SECRET,
  url: env.TEMPO_ID_URL,
}))

const cookieOptions = {
  httpOnly: true,
  path: '/',
  prefix: 'host',
  sameSite: 'Lax',
  secure: true,
} as const

const sessionCookie = 'tempo_id'

// What the callback does once Tempo ID returns, set at the start of each sign-in.
const intentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('confirm'), token: z.string().min(1) }),
  z.object({ kind: z.literal('dash') }),
  z.object({ kind: z.literal('link'), token: z.string().min(1) }),
  z.object({ challengeId: z.string().min(1), kind: z.literal('x_oauth') }),
  z.object({ challengeId: z.string().min(1), kind: z.literal('x_proof') }),
])

export type Intent = z.infer<typeof intentSchema>

export function create(env: Env) {
  return Accounts.create({
    clientId: env.TEMPO_ID_CLIENT_ID,
    // A preview signs in as its own app, whose client ID is its origin, with no client secret.
    clientSecret: URL.canParse(env.TEMPO_ID_CLIENT_ID) ? undefined : env.TEMPO_ID_CLIENT_SECRET,
    plugins: [backend({ sessions: Sessions_.durableObject(env.TEMPO_ID_SESSIONS) })],
    url: env.TEMPO_ID_URL,
  })
}

/**
 * Returns the permissions of a Tipbot access key: a limit on one token, with `transfer` and
 * `transferWithMemo` on it, to `recipients` alone when it names them.
 */
export function permissions(input: {
  chainId: number
  expiresAt: string
  limit: bigint
  periodSeconds: number
  recipients?: readonly string[] | undefined
  tokenAddress: string
}) {
  const token = Address.checksum(input.tokenAddress)
  const recipients = input.recipients?.map((recipient) => Address.checksum(recipient))
  return {
    chainId: input.chainId,
    expiry: Math.floor(new Date(input.expiresAt).getTime() / 1000),
    limits: [
      { limit: input.limit, period: input.periodSeconds, token },
      ...[Tempo.getAccessKeyFeeLimit(input.chainId, token, input.periodSeconds)].filter(
        (limit) => limit !== undefined,
      ),
    ],
    // Named scopes replace the defaults, which also allow the MPP channel reserve.
    scopes: ['transfer(address,uint256)', 'transferWithMemo(address,uint256,bytes32)'].map(
      (signature) => ({
        address: token,
        selector: AbiFunction.getSelector(signature),
        ...(recipients ? { recipients } : {}),
      }),
    ),
  }
}

/**
 * Returns the funding hint of a sign-in: $1 of the workspace's token, such as OUSD, on mainnet and
 * testnet. Tempo ID lists no tokens of other chains, so any US dollar token counts there.
 */
export function funding(chainId: number, tokenAddress: string) {
  return chainId === Tempo.chainLookup.mainnet || chainId === Tempo.chainLookup.testnet
    ? { amount: '1', token: Address.checksum(tokenAddress) }
    : { amount: '1', currency: 'USD' }
}

/** Starts a Tempo ID sign-in, and returns the URL of Tempo ID's page. */
export async function start<env extends { Bindings: Env }>(
  c: Context<env>,
  input: {
    accessKey?: ReturnType<typeof permissions> | undefined
    funding?: ReturnType<typeof funding> | undefined
    intent: Intent
  },
) {
  const started = await create(c.env).backend.start({
    accessKey: input.accessKey ?? false,
    ...(input.funding ? { funding: input.funding } : {}),
    redirectUri: new URL('/api/auth/callback', c.req.url).toString(),
  })
  await DB.create(c.env.DB)
    .insertInto('tempo_id_intent')
    .values({
      created_at: new Date().toISOString(),
      // Tempo ID keeps a sign-in for 10 minutes, or 20 with funding.
      expires_at: new Date(Date.now() + 20 * 60 * 1000).toISOString(), // 20 minutes
      intent: JSON.stringify(input.intent),
      session_id: started.id,
    })
    .execute()
  setCookie(c, sessionCookie, started.id, cookieOptions)
  return started.url
}

/**
 * Redeems Tempo ID's callback, and returns its intent and session. Returns `undefined` without a
 * sign-in in progress, such as for a callback that arrives twice.
 */
export async function complete<env extends { Bindings: Env }>(c: Context<env>) {
  const id = getCookie(c, sessionCookie, 'host')
  if (!id) return undefined
  // Deleting the row makes the intent single-use, so a callback that arrives twice runs it once.
  const row = await DB.create(c.env.DB)
    .deleteFrom('tempo_id_intent')
    .where('session_id', '=', id)
    .where('expires_at', '>', new Date().toISOString())
    .returning('intent')
    .executeTakeFirst()
  const intent = readIntent(row?.intent)
  if (!intent) return undefined
  const session = await create(c.env).backend.complete({ id, url: c.req.url })
  return { intent, session }
}

/** Returns the session of the request's cookie, or `undefined` without one. */
export async function get<env extends { Bindings: Env }>(c: Context<env>) {
  const id = getCookie(c, sessionCookie, 'host')
  if (!id) return undefined
  const session = await create(c.env).backend.get({ id })
  // Tipbot signs in through Tempo ID alone, so a session of another method is no session.
  return session?.method === 'tempo-id' ? session : undefined
}

/** Signs out: revokes the session's refresh token, and deletes the cookie. */
export async function end<env extends { Bindings: Env }>(c: Context<env>) {
  const id = getCookie(c, sessionCookie, 'host')
  if (id)
    await create(c.env)
      .backend.end({ id })
      .catch(() => undefined)
  deleteCookie(c, sessionCookie, cookieOptions)
}

/**
 * Returns the session's access key as Tipbot stores it: its address, public key, encrypted private
 * key, signed key authorization, and the Tempo Account it acts for.
 */
export async function adopt(
  env: Pick<Env, 'SECRET_KEY'>,
  session: { accessKey?: Key | undefined },
) {
  const key = session.accessKey
  if (!key?.privateKey) throw new Error('Tempo ID did not authorize an access key.')
  const publicKey = Secp256k1.getPublicKey({ privateKey: key.privateKey })
  return {
    address: Address.checksum(Address.fromPublicKey(publicKey)),
    ciphertext: await AccessKey.encrypt(env, key.privateKey),
    keyAuthorization: key.keyAuthorization as unknown,
    privateKey: key.privateKey,
    publicKey: PublicKey.toHex(publicKey),
    rootAddress: Address.checksum(key.account),
  }
}

type Key = { account: string; keyAuthorization: unknown; privateKey?: `0x${string}` | undefined }

/** Returns the signed-in account's address, or `undefined` without a Tempo ID session. */
export async function getAddress(env: Env, request: Request) {
  const id = readCookie(request, sessionCookie)
  if (!id) return undefined
  const accounts = create(env)
  const session = await accounts.backend.get({ id }).catch(() => undefined)
  if (session?.method !== 'tempo-id') return undefined
  if (session.accessKey) return Address.checksum(session.accessKey.account)
  // A sign-in without an access key reads no account, so the session's access token reads it.
  const account = await accounts.account
    .get({ accessToken: session.accessToken })
    .catch(() => undefined)
  return account ? Address.checksum(account.address) : undefined
}

function readIntent(value: string | undefined) {
  if (!value) return undefined
  try {
    return intentSchema.parse(JSON.parse(value))
  } catch {
    return undefined
  }
}

function readCookie(request: Request, name: string) {
  const prefix = `__Host-${name}=`
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const value = part.trim()
    if (value.startsWith(prefix)) return decodeURIComponent(value.slice(prefix.length))
  }
  return undefined
}
