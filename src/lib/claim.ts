import { Address, Base64, Hex, Secp256k1, Signature } from 'ox'
import { AccountConfig, KeyAuthorization, TxEnvelopeTempo } from 'ox/tempo'
import { createClient, decodeFunctionData, http } from 'viem'
import { Abis, Actions, Addresses } from 'viem/tempo'
import * as AccessKey from '#/lib/accessKey.ts'
import * as Nanoid from '#/lib/nanoid.ts'
import * as Tempo from '#/lib/tempo.ts'
import type * as TempoId from '#/lib/tempoId.ts'
import type * as DB from '#db/client.ts'
import type { DB as Database } from '#db/types.gen.ts'

/** The OAuth grant type of a device code poll (RFC 8628 §3.4). */
const deviceGrantType = 'urn:ietf:params:oauth:grant-type:device_code'

/**
 * Whether tips to a member without a wallet go to a claimable account. Off until Tempo ID serves
 * claims, since only a claim lets the recipient spend a tip to a claimable account.
 */
export function isEnabled(env: Pick<Env, 'CLAIMABLE_ACCOUNTS'>) {
  return env.CLAIMABLE_ACCOUNTS === 'enabled'
}

/** Returns the account configuration of a claimable account's row. */
export function getConfig(row: Pick<Database.Selectable.claimable_account, 'config'>) {
  return AccountConfig.fromRpc(JSON.parse(row.config) as AccountConfig.Rpc)
}

/**
 * Returns the configuration of a new claimable account: a configurable account whose sole owner is
 * `owner`, under a random salt, so that each account has an address of its own.
 */
export function createConfig(owner: Address.Address) {
  return AccountConfig.from({
    owners: [{ owner: Address.checksum(owner), weight: 1 }],
    salt: Hex.random(32),
    threshold: 1,
  })
}

/**
 * Returns the claimable account of a provider identity on a chain, and creates it first without one:
 * an `account` row for its address, and the encrypted key of its sole owner.
 */
export async function getOrCreate(
  env: Pick<Env, 'SECRET_KEY'>,
  db: DB.Type,
  input: { chainId: number; providerIdentityId: string },
) {
  const select = () =>
    db
      .selectFrom('claimable_account')
      .innerJoin('account', 'account.id', 'claimable_account.account_id')
      .selectAll('claimable_account')
      .select([
        'account.address as account_address',
        'account.created_at as account_created_at',
        'account.updated_at as account_updated_at',
      ])
      .where('claimable_account.provider_identity_id', '=', input.providerIdentityId)
      .where('claimable_account.chain_id', '=', input.chainId)
      .executeTakeFirst()
  const existing = await select()
  if (existing) return existing

  const key = AccessKey.generate()
  const config = createConfig(key.address)
  const now = new Date().toISOString()
  const accountId = Nanoid.generate()
  await db
    .insertInto('account')
    .values({
      address: Address.checksum(AccountConfig.getAddress(config)),
      created_at: now,
      id: accountId,
      updated_at: now,
    })
    .execute()
  const inserted = await db
    .insertInto('claimable_account')
    .values({
      account_id: accountId,
      chain_id: input.chainId,
      claimed_at: null,
      config: JSON.stringify(AccountConfig.toRpc(config)),
      created_at: now,
      id: Nanoid.generate(),
      key_address: key.address,
      key_ciphertext: await AccessKey.encrypt(env, key.privateKey),
      provider_identity_id: input.providerIdentityId,
      updated_at: now,
    })
    .onConflict((oc) => oc.columns(['provider_identity_id', 'chain_id']).doNothing())
    .executeTakeFirst()
  // A concurrent tip created the account first, so this address receives nothing.
  if (!inserted.numInsertedOrUpdatedRows)
    await db.deleteFrom('account').where('id', '=', accountId).execute()
  const row = await select()
  if (!row) throw new Error('Claimable account was not created.')
  return row
}

/**
 * Returns the claim that Tempo ID registers: the account, its configuration, and the owner's key,
 * which stays as Tipbot's access key with the permissions of a Tipbot connection.
 */
export function getClaim(
  row: Pick<Database.Selectable.claimable_account, 'chain_id' | 'config' | 'key_address'>,
  permissions: ReturnType<typeof TempoId.permissions>,
) {
  const config = getConfig(row)
  return {
    access_key: {
      address: Address.checksum(row.key_address),
      expiry: permissions.expiry,
      limits: permissions.limits.map((limit) => ({
        limit: limit.limit.toString(),
        period: limit.period,
        token: limit.token,
      })),
      scopes: permissions.scopes,
    },
    account: Address.checksum(AccountConfig.getAddress(config)),
    chain: row.chain_id,
    config: {
      owners: config.owners.map((owner) => ({ owner: owner.owner, weight: owner.weight })),
      salt: config.salt,
      threshold: config.threshold,
    },
  }
}

/**
 * A claim that Tempo ID prepared: its transaction, unsigned, and the digests the owner signs: the
 * transaction's, and the key authorization's when Tempo ID asks for one.
 */
export type Pending = {
  digests: { key_authorization?: Hex.Hex | undefined; transaction: Hex.Hex }
  expires_at: string
  id: string
  transaction: Hex.Hex
}

/**
 * Checks that the claim's transaction does what the claim asks, and nothing else, and returns the
 * digest that the owner signs. The owner's signature authorizes any transaction of the account, so
 * Tipbot signs only one that authorizes its own key with Tipbot's permissions, and then hands the
 * account to one new owner.
 */
export function verify(input: {
  config: AccountConfig.Config
  keyAddress: string
  pending: Pick<Pending, 'digests' | 'transaction'>
  permissions: ReturnType<typeof TempoId.permissions>
}) {
  const account = AccountConfig.getAddress(input.config)
  const keyAddress = Address.checksum(input.keyAddress)
  const transaction = TxEnvelopeTempo.deserialize(input.pending.transaction as never)
  if (transaction.chainId !== input.permissions.chainId)
    throw new Error('Claim transaction is for another chain.')
  if (transaction.keyAuthorization) throw new Error('Claim transaction authorizes another key.')
  if (transaction.authorizationList?.length)
    throw new Error('Claim transaction delegates the account.')
  if (transaction.signature) throw new Error('Claim transaction is already signed.')
  const [authorize, update] = transaction.calls
  if (transaction.calls.length !== 2 || !authorize || !update)
    throw new Error('Claim transaction must authorize the key, then update the owners.')
  if (transaction.calls.some((call) => call.value && call.value > 0n))
    throw new Error('Claim transaction sends value.')

  if (!authorize.to || !Address.isEqual(authorize.to, Addresses.accountKeychain))
    throw new Error('Claim transaction must authorize the key on the keychain.')
  const authorized = decodeFunctionData({ abi: Abis.accountKeychain, data: authorize.data ?? '0x' })
  if (authorized.functionName !== 'authorizeKey' || authorized.args.length !== 3)
    throw new Error('Claim transaction must authorize the key.')
  const [keyId, signatureType, keyConfig] = authorized.args as unknown as [
    Address.Address,
    number,
    {
      allowAnyCalls: boolean
      allowedCalls: readonly {
        selectorRules: readonly { recipients: readonly Address.Address[]; selector: Hex.Hex }[]
        target: Address.Address
      }[]
      enforceLimits: boolean
      expiry: bigint
      limits: readonly { amount: bigint; period: bigint; token: Address.Address }[]
    },
  ]
  // Signature type 0 is secp256k1.
  if (!Address.isEqual(keyId, keyAddress) || signatureType !== 0)
    throw new Error('Claim transaction authorizes another key.')
  if (keyConfig.expiry !== BigInt(input.permissions.expiry))
    throw new Error('Claim transaction key expiry does not match Tipbot policy.')
  const limits = input.permissions.limits
  if (
    !keyConfig.enforceLimits ||
    keyConfig.limits.length !== limits.length ||
    !keyConfig.limits.every((limit, index) => {
      const expected = limits[index]!
      return (
        Address.isEqual(limit.token, expected.token) &&
        limit.amount === expected.limit &&
        limit.period === BigInt(expected.period)
      )
    })
  )
    throw new Error('Claim transaction key limits do not match Tipbot policy.')
  const rules = keyConfig.allowedCalls.flatMap((call) =>
    call.selectorRules.map((rule) => ({ rule, target: call.target })),
  )
  if (
    keyConfig.allowAnyCalls ||
    rules.length !== input.permissions.scopes.length ||
    !input.permissions.scopes.every((scope) =>
      rules.some(
        ({ rule, target }) =>
          Address.isEqual(target, scope.address) &&
          rule.selector.toLowerCase() === scope.selector.toLowerCase() &&
          rule.recipients.length === 0,
      ),
    )
  )
    throw new Error('Claim transaction key scopes do not match Tipbot policy.')

  if (!update.to || !Address.isEqual(update.to, Addresses.configurableAccount))
    throw new Error('Claim transaction must update the account owners.')
  const updated = decodeFunctionData({ abi: Abis.configurableAccount, data: update.data ?? '0x' })
  if (updated.functionName !== 'updateConfig')
    throw new Error('Claim transaction must update the account owners.')
  const [current, threshold, owners] = updated.args
  if (AccountConfig.getCommitment(current) !== AccountConfig.getCommitment(input.config))
    throw new Error('Claim transaction updates another configuration.')
  const [owner] = owners
  if (threshold !== 1 || owners.length !== 1 || !owner || owner.weight !== 1)
    throw new Error('Claim transaction must hand the account to one owner.')
  if (Address.isEqual(owner.owner, keyAddress))
    throw new Error('Claim transaction keeps the Tipbot key as owner.')

  const digest = AccountConfig.getSignPayload({
    account,
    config: input.config,
    payload: TxEnvelopeTempo.getSignPayload(transaction),
  })
  if (digest !== input.pending.digests.transaction.toLowerCase())
    throw new Error('Claim digest does not match its transaction.')

  // Tipbot signs a key authorization only for its own key with Tipbot's permissions, as the account
  // signs it, or as its owner signs for the account.
  const keyAuthorization = input.pending.digests.key_authorization?.toLowerCase()
  if (keyAuthorization) {
    const payload = KeyAuthorization.getSignPayload(
      getAuthorization({ account, keyAddress, permissions: input.permissions }),
    )
    const expected = [
      payload,
      AccountConfig.getSignPayload({ account, config: input.config, payload }),
    ]
    if (!expected.includes(keyAuthorization as Hex.Hex))
      throw new Error('Claim key authorization does not match Tipbot policy.')
  }
  return {
    digests: { keyAuthorization: keyAuthorization as Hex.Hex | undefined, transaction: digest },
    owner: Address.checksum(owner.owner),
  }
}

/** Signs the verified digests of a claim with the owner's key: raw secp256k1 signatures. */
export function sign(privateKey: Hex.Hex, digests: ReturnType<typeof verify>['digests']) {
  const signDigest = (payload: Hex.Hex) => Signature.toHex(Secp256k1.sign({ payload, privateKey }))
  return {
    ...(digests.keyAuthorization
      ? { key_authorization: signDigest(digests.keyAuthorization) }
      : {}),
    transaction: signDigest(digests.transaction),
  }
}

/**
 * Requests a device code for the claim. Tipbot's backend is the device: it polls the code, and the
 * member approves it on Tempo ID's page with their passkey.
 */
export async function requestDeviceCode(
  env: Pick<Env, 'TEMPO_ID_CLIENT_ID' | 'TEMPO_ID_CLIENT_SECRET' | 'TEMPO_ID_URL'>,
  claim: ReturnType<typeof getClaim>,
) {
  const body = new URLSearchParams({
    chain_id: String(claim.chain),
    claim: Base64.fromString(JSON.stringify(claim), { pad: false, url: true }),
    device: 'Tipbot',
  })
  const response = await fetch(new URL('/device/code', env.TEMPO_ID_URL), {
    body: withClient(env, body),
    headers: getHeaders(env),
    method: 'POST',
  })
  const json = (await response.json().catch(() => ({}))) as {
    device_code?: string
    error?: string
    error_description?: string
    expires_in?: number
    verification_uri_complete?: string
  }
  if (!response.ok || !json.device_code || !json.verification_uri_complete)
    throw new Error(json.error_description ?? json.error ?? 'Tempo ID refused the claim.')
  return {
    deviceCode: json.device_code,
    expiresAt: new Date(Date.now() + (json.expires_in ?? 600) * 1000).toISOString(), // 10 minutes
    verificationUri: json.verification_uri_complete,
  }
}

/**
 * Polls the claim's device code once. Returns `pending` until the member approves, the claim to
 * sign once they do, `approved` once Tempo ID issues tokens, or `failed`.
 */
export async function pollDeviceCode(
  env: Pick<Env, 'TEMPO_ID_CLIENT_ID' | 'TEMPO_ID_CLIENT_SECRET' | 'TEMPO_ID_URL'>,
  deviceCode: string,
): Promise<
  | { status: 'approved' }
  | { claim: Pending; status: 'claim' }
  | { message: string; status: 'failed' }
  | { status: 'pending' }
> {
  const response = await fetch(new URL('/oauth2/token', env.TEMPO_ID_URL), {
    body: withClient(
      env,
      new URLSearchParams({ device_code: deviceCode, grant_type: deviceGrantType }),
    ),
    headers: getHeaders(env),
    method: 'POST',
  })
  // Tipbot reads the claimed account onchain, so it keeps none of the tokens.
  if (response.ok) return { status: 'approved' }
  const json = (await response.json().catch(() => ({}))) as {
    claim?: Pending
    error?: string
    error_description?: string
  }
  if (json.error === 'claim_pending' && json.claim) return { claim: json.claim, status: 'claim' }
  if (json.error === 'authorization_pending' || json.error === 'slow_down')
    return { status: 'pending' }
  return {
    message: (() => {
      if (json.error === 'access_denied') return 'The claim was declined in Tempo ID.'
      if (json.error === 'expired_token') return 'The claim expired. Try again.'
      return json.error_description ?? 'Tempo ID could not complete the claim.'
    })(),
    status: 'failed',
  }
}

/**
 * Submits the owner's signature of a pending claim, and Tempo ID broadcasts its transaction. Returns
 * `expired` for a claim that Tempo ID no longer holds, whose next poll prepares a new one.
 */
export async function submit(
  env: Pick<Env, 'TEMPO_ID_URL'>,
  input: { id: string; signatures: ReturnType<typeof sign> },
): Promise<{ status: 'claimed'; transactionHash: string } | { status: 'expired' }> {
  const response = await fetch(new URL('/v1/account/claim', env.TEMPO_ID_URL), {
    body: JSON.stringify({ id: input.id, signatures: input.signatures }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
  const json = (await response.json().catch(() => ({}))) as {
    error?: string
    error_description?: string
    message?: string
    transaction_hash?: string
  }
  if (response.ok && json.transaction_hash)
    return { status: 'claimed', transactionHash: json.transaction_hash }
  if (json.error === 'claim_expired' || response.status === 404 || response.status === 410)
    return { status: 'expired' }
  throw new Error(
    json.error_description ?? json.message ?? json.error ?? 'Tempo ID refused the claim.',
  )
}

/**
 * Checks onchain that the claim landed: the account has left its Tipbot-owned configuration, and
 * Tipbot's key is an access key of the account.
 */
export async function isClaimed(
  env: Pick<Env, 'RPC_CREDENTIALS' | 'RPC_URL_MAINNET' | 'RPC_URL_TESTNET'>,
  input: { chainId: number; config: AccountConfig.Config; keyAddress: string },
) {
  const client = createClient({
    chain: Tempo.getChain(input.chainId),
    transport: http(Tempo.getRpcUrl(env, input.chainId)),
  })
  const account = AccountConfig.getAddress(input.config)
  const [commitment, metadata] = await Promise.all([
    Actions.accounts.getConfigCommitment(client, { account }),
    Actions.accessKey.getMetadata(client, {
      accessKey: Address.checksum(input.keyAddress),
      account,
    }),
  ])
  if (BigInt(commitment) === 0n) return false
  if (commitment === AccountConfig.getCommitment(input.config)) return false
  if (metadata.isRevoked) return false
  return metadata.expiry > BigInt(Math.floor(Date.now() / 1000))
}

/**
 * Returns the key authorization that Tipbot stores for a claimed account's access key, signed by the
 * key. The claim authorized the key onchain, so Tipbot never sends this one; its tip checks read
 * the permissions.
 */
export function getKeyAuthorization(input: {
  account: Address.Address
  permissions: ReturnType<typeof TempoId.permissions>
  privateKey: Hex.Hex
}) {
  const authorization = getAuthorization({
    account: input.account,
    keyAddress: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: input.privateKey })),
    permissions: input.permissions,
  })
  return KeyAuthorization.toRpc(
    KeyAuthorization.from(authorization, {
      signature: Secp256k1.sign({
        payload: KeyAuthorization.getSignPayload(authorization),
        privateKey: input.privateKey,
      }),
    }) as KeyAuthorization.Signed,
  )
}

/** The key authorization of Tipbot's key on a claimed account, with Tipbot's permissions. */
function getAuthorization(input: {
  account: Address.Address
  keyAddress: Address.Address
  permissions: ReturnType<typeof TempoId.permissions>
}) {
  return KeyAuthorization.from({
    account: input.account,
    address: input.keyAddress,
    chainId: BigInt(input.permissions.chainId),
    expiry: input.permissions.expiry,
    limits: input.permissions.limits,
    scopes: input.permissions.scopes,
    type: 'secp256k1',
  } as never)
}

function getHeaders(env: Pick<Env, 'TEMPO_ID_CLIENT_ID' | 'TEMPO_ID_CLIENT_SECRET'>) {
  const secret = getClientSecret(env)
  const credentials = secret
    ? btoa(encodeURIComponent(env.TEMPO_ID_CLIENT_ID) + ':' + encodeURIComponent(secret))
    : undefined
  return {
    'content-type': 'application/x-www-form-urlencoded',
    ...(credentials ? { authorization: 'Basic ' + credentials } : {}),
  }
}

function withClient(
  env: Pick<Env, 'TEMPO_ID_CLIENT_ID' | 'TEMPO_ID_CLIENT_SECRET'>,
  body: URLSearchParams,
) {
  // A preview's app has no client secret, so it names its client ID in the body instead.
  if (!getClientSecret(env)) body.set('client_id', env.TEMPO_ID_CLIENT_ID)
  return body
}

function getClientSecret(env: Pick<Env, 'TEMPO_ID_CLIENT_ID' | 'TEMPO_ID_CLIENT_SECRET'>) {
  // A preview signs in as its own app, whose client ID is its origin, with no client secret.
  return URL.canParse(env.TEMPO_ID_CLIENT_ID) ? undefined : env.TEMPO_ID_CLIENT_SECRET
}
