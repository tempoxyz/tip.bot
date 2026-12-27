import { sql } from 'kysely'
import { Address, Base64, Hash, Hex, Secp256k1, Signature } from 'ox'
import { AccountConfig, KeyAuthorization, TxEnvelopeTempo } from 'ox/tempo'
import { createClient, decodeFunctionData, http, TransactionReceiptNotFoundError } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  getTransactionReceipt,
  prepareTransactionRequest,
  sendRawTransactionSync,
  signTransaction,
} from 'viem/actions'
import { Abis, Account, Actions, Addresses } from 'viem/tempo'
import * as AccessKey from '#/lib/accessKey.ts'
import * as Nanoid from '#/lib/nanoid.ts'
import * as Tempo from '#/lib/tempo.ts'
import type * as TempoId from '#/lib/tempoId.ts'
import type * as DB from '#db/client.ts'
import type { DB as Database } from '#db/types.gen.ts'

/** The OAuth grant type of a device code poll (RFC 8628 §3.4). */
const deviceGrantType = 'urn:ietf:params:oauth:grant-type:device_code'

/** How long a sweep waits since an account's latest tip started, so that the tip's row exists. */
export const tipGraceMs = 60 * 1000 // 1 minute

/** How long a sweep waits for an unconfirmed tip to land before it moves the account anyway. */
const tipLandingMs = 10 * 60 * 1000 // 10 minutes

/** How long one try of a sweep holds its account, longer than its transaction can take to land. */
export const sweepLeaseMs = 5 * 60 * 1000 // 5 minutes

/**
 * How long a claim holds its account against sweeps once Tipbot's key signs it over, longer than
 * the claim's transaction can take to land.
 */
export const claimLeaseMs = 5 * 60 * 1000 // 5 minutes

/**
 * How many tips one refund transaction pays back: Tempo takes at most 32 calls in a transaction,
 * and D1 binds at most 100 parameters in a query, such as the one that marks a refund's tips. A
 * refund of more tips pays the rest in the next tries.
 */
export const refundBatchSize = 32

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
 * Returns the open claimable account of a provider identity on a chain, and creates it first without
 * one: an `account` row for its address, and the encrypted key of its sole owner. Returns
 * `undefined` once the identity claimed its account on the chain, such as before a disconnect, so
 * its tips queue as pending tips instead of paying a wallet it left.
 *
 * `expiresAt` is the end of the tip's pending-tip window, the expiry of its sender's access key: the
 * account refunds its tips once the last of their windows ends. Each call marks the account as
 * tipped, which holds off its sweep until the tip's row is there for the sweep to see.
 */
export async function getOrCreate(
  env: Pick<Env, 'SECRET_KEY'>,
  db: DB.Type,
  input: { chainId: number; expiresAt: string; providerIdentityId: string },
): Promise<OpenAccount | undefined> {
  const select = () => getOpen(db, input)
  // Marks the account as tipped and extends its window to the tip's, unless a sweep retired it
  // first, in which case the tip opens the identity's next account.
  const touch = async (row: OpenAccount): Promise<OpenAccount | undefined> => {
    if (row.claimed_at) return undefined
    const now = new Date().toISOString()
    const touched = await db
      .updateTable('claimable_account')
      .set({
        expires_at: sql<string>`max(${sql.ref('expires_at')}, ${input.expiresAt})`,
        tipped_at: now,
        updated_at: now,
      })
      .where('id', '=', row.id)
      .where('sweep_started_at', 'is', null)
      .where('swept_at', 'is', null)
      .executeTakeFirst()
    if (!touched.numUpdatedRows) return await getOrCreate(env, db, input)
    return {
      ...row,
      expires_at: row.expires_at > input.expiresAt ? row.expires_at : input.expiresAt,
      tipped_at: now,
    }
  }
  const existing = await select()
  if (existing) return await touch(existing)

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
      expires_at: input.expiresAt,
      id: Nanoid.generate(),
      key_address: key.address,
      key_ciphertext: await AccessKey.encrypt(env, key.privateKey),
      provider_identity_id: input.providerIdentityId,
      sweep_attempted_at: null,
      tipped_at: now,
      updated_at: now,
    })
    // The identity's open account on the chain is unique.
    .onConflict((oc) => oc.doNothing())
    .executeTakeFirst()
  const row = await select()
  // A concurrent tip created the account first, so this address receives nothing, and this tip
  // marks and extends that account like any other.
  if (!inserted.numInsertedOrUpdatedRows) {
    await db.deleteFrom('account').where('id', '=', accountId).execute()
    return row ? await touch(row) : await getOrCreate(env, db, input)
  }
  if (!row) throw new Error('Claimable account was not created.')
  return row
}

/** Returns the open claimable account of a provider identity on a chain, if it has one. */
async function getOpen(db: DB.Type, input: { chainId: number; providerIdentityId: string }) {
  return await db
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
    .where('claimable_account.sweep_started_at', 'is', null)
    .where('claimable_account.swept_at', 'is', null)
    .executeTakeFirst()
}

type OpenAccount = NonNullable<Awaited<ReturnType<typeof getOpen>>>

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

/** A claim that Tempo ID prepared: its transaction, unsigned, and the digest the owner signs. */
export type Pending = { digest: Hex.Hex; expires_at: string; id: string; transaction: Hex.Hex }

/**
 * Checks that the claim's transaction does what the claim asks, and nothing else, and returns the
 * digest that the owner signs. The owner's signature authorizes any transaction of the account, so
 * Tipbot signs only one that authorizes its own key with Tipbot's permissions, and then hands the
 * account to one new owner.
 */
export function verify(input: {
  config: AccountConfig.Config
  keyAddress: string
  pending: Pick<Pending, 'digest' | 'transaction'>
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
  if (digest !== input.pending.digest.toLowerCase())
    throw new Error('Claim digest does not match its transaction.')
  return { digest, owner: Address.checksum(owner.owner) }
}

/** Signs a verified claim digest with the owner's key: a raw secp256k1 signature. */
export function sign(privateKey: Hex.Hex, digest: Hex.Hex) {
  return Signature.toHex(Secp256k1.sign({ payload: digest, privateKey }))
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
    interval?: number
    verification_uri_complete?: string
  }
  if (!response.ok || !json.device_code || !json.verification_uri_complete)
    throw new Error(json.error_description ?? json.error ?? 'Tempo ID refused the claim.')
  return {
    deviceCode: json.device_code,
    expiresAt: new Date(Date.now() + (json.expires_in ?? 600) * 1000).toISOString(), // 10 minutes
    // RFC 8628 §3.2: a client polls every 5 seconds without an `interval`.
    interval: json.interval ?? 5, // 5 seconds
    verificationUri: json.verification_uri_complete,
  }
}

/**
 * Polls the claim's device code once. Returns `pending` until the member approves, `slow_down`
 * when Tempo ID asks for a longer interval, the claim to sign once they approve, `approved` once
 * Tempo ID issues tokens, or `failed`.
 */
export async function pollDeviceCode(
  env: Pick<Env, 'TEMPO_ID_CLIENT_ID' | 'TEMPO_ID_CLIENT_SECRET' | 'TEMPO_ID_URL'>,
  deviceCode: string,
): Promise<
  | { status: 'approved' }
  | { claim: Pending; status: 'claim' }
  | { message: string; status: 'failed' }
  | { status: 'pending' }
  | { status: 'slow_down' }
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
  if (json.error === 'authorization_pending') return { status: 'pending' }
  if (json.error === 'slow_down') return { status: 'slow_down' }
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
  input: { id: string; signature: Hex.Hex },
): Promise<{ status: 'claimed'; transactionHash: string } | { status: 'expired' }> {
  const response = await fetch(new URL('/v1/account/claim', env.TEMPO_ID_URL), {
    body: JSON.stringify({ id: input.id, signature: input.signature }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
  const json = (await response.json().catch(() => ({}))) as {
    error?: string
    error_description?: string
    message?: string
    reason?: string
    transaction_hash?: string
  }
  if (response.ok && json.transaction_hash)
    return { status: 'claimed', transactionHash: json.transaction_hash }
  // Tempo ID names the error in `reason`. An expired claim's next poll returns its new transaction.
  const reason = json.reason ?? json.error
  if (reason === 'claim_expired' || response.status === 404 || response.status === 410)
    return { status: 'expired' }
  if (reason === 'claim_conflict')
    throw new Error('This account is already claimed, or another claim of it is in progress.')
  throw new Error(
    json.error_description ?? json.message ?? json.error ?? 'Tempo ID refused the claim.',
  )
}

/**
 * Checks onchain that the claim landed: the account has left its Tipbot-owned configuration, and
 * Tipbot's key is an access key of the account. Returns the key's expiry once it did, or `false`.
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
  if (metadata.expiry <= BigInt(Math.floor(Date.now() / 1000))) return false
  return { expiresAt: new Date(Number(metadata.expiry) * 1000).toISOString() }
}

/**
 * Sweeps a claimable account's balance with its owner's key: `refund` returns each tip to its
 * sender, and `forward` sends the whole balance to `to`, the wallet its member connected instead.
 * Tipbot's fee payer pays the fee, so every tip leaves whole. The first try retires the account, so
 * new tips open the identity's next one, and the account closes once a try's transaction lands, or
 * once it has nothing to send.
 *
 * Returns `undefined` when the account stays open after this try: it is closed or claimed, it was
 * claimed onchain without its link, which this marks as claimed, another try holds it, it was tipped
 * in the last minute or has a tip still landing, an earlier try's transaction may still land, a
 * refund's pending-tip window hasn't ended, or a refund finds less than its confirmed tips paid,
 * which reopens the account and leaves it for someone to check rather than guess whom to pay. A
 * refund that finds more returns each confirmed tip once and reopens the account with the rest,
 * which its member can still claim or forward.
 */
export async function sweep(
  env: Pick<
    Env,
    | 'FEE_PAYER_PRIVATE_KEY_MAINNET'
    | 'FEE_PAYER_PRIVATE_KEY_TESTNET'
    | 'RPC_CREDENTIALS'
    | 'RPC_URL_MAINNET'
    | 'RPC_URL_TESTNET'
    | 'SECRET_KEY'
  >,
  db: DB.Type,
  input:
    | { id: string; kind: 'forward'; to: Address.Address }
    | { id: string; kind: 'refund'; to?: undefined },
) {
  const row = await db
    .selectFrom('claimable_account')
    .select(['account_id', 'chain_id', 'config', 'key_ciphertext'])
    .where('id', '=', input.id)
    .where('claimed_at', 'is', null)
    .where('swept_at', 'is', null)
    .executeTakeFirst()
  if (!row) return undefined
  const config = getConfig(row)
  const client = createClient({
    chain: Tempo.getChain(row.chain_id),
    transport: http(Tempo.getRpcUrl(env, row.chain_id)),
  })
  const account = Address.checksum(AccountConfig.getAddress(config))
  const commitment = await Actions.accounts.getConfigCommitment(client, { account })
  // A claim moved the account to its member's passkey, so Tipbot's key no longer signs for it, and
  // the account leaves the cron's queue. The member's next connect finds it in their Tempo ID.
  if (BigInt(commitment) !== 0n && commitment !== AccountConfig.getCommitment(config)) {
    await db
      .updateTable('claimable_account')
      .set({ claimed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .where('id', '=', input.id)
      .where('claimed_at', 'is', null)
      .where('swept_at', 'is', null)
      .execute()
    return undefined
  }

  // Each try leases the account, so one try at a time moves it, such as a connect's and the cron's,
  // and a try cut off frees it when its lease ends. A tip marks the account before it inserts its
  // row, so a minute later that row is there to see, and a tip after the first lease opens the
  // identity's next account instead.
  const now = new Date()
  const leased = await db
    .updateTable('claimable_account')
    .set({
      // A try that may have sent its transaction keeps its kind until the next try checks it.
      sweep_kind: sql<
        'forward' | 'refund'
      >`case when ${sql.ref('sweep_transaction_hash')} is null then ${input.kind} else ${sql.ref('sweep_kind')} end`,
      sweep_started_at: now.toISOString(),
      updated_at: now.toISOString(),
    })
    .where('id', '=', input.id)
    .where('claimed_at', 'is', null)
    .where('swept_at', 'is', null)
    .where('tipped_at', '<=', new Date(now.getTime() - tipGraceMs).toISOString())
    .where((eb) =>
      eb.or([
        eb('sweep_started_at', 'is', null),
        eb('sweep_started_at', '<=', new Date(now.getTime() - sweepLeaseMs).toISOString()),
      ]),
    )
    // A claim signing the account over to its member holds it, so no sweep empties it under them.
    .where((eb) =>
      eb.or([
        eb('claim_started_at', 'is', null),
        eb('claim_started_at', '<=', new Date(now.getTime() - claimLeaseMs).toISOString()),
      ]),
    )
    .$if(input.kind === 'refund', (qb) => qb.where('expires_at', '<=', now.toISOString()))
    .executeTakeFirst()
  if (!leased.numUpdatedRows) return undefined
  const close = async (transactionHash: Hex.Hex | null) => {
    await db
      .updateTable('claimable_account')
      .set({
        sweep_transaction_hash: transactionHash,
        swept_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', input.id)
      .execute()
  }
  // Reopens the account, unless the identity has opened its next one, so its member can still claim
  // it or connect a wallet that takes its balance.
  const reopen = async () => {
    await db
      .updateTable('claimable_account')
      .set({ sweep_kind: null, sweep_started_at: null, updated_at: new Date().toISOString() })
      .where('id', '=', input.id)
      .where('swept_at', 'is', null)
      .where('sweep_transaction_hash', 'is', null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('claimable_account as other')
              .select('other.id')
              .whereRef('other.provider_identity_id', '=', 'claimable_account.provider_identity_id')
              .whereRef('other.chain_id', '=', 'claimable_account.chain_id')
              .where('other.sweep_started_at', 'is', null)
              .where('other.swept_at', 'is', null),
          ),
        ),
      )
      .execute()
  }
  const load = async () => {
    const tips = await db
      .selectFrom('tip')
      .innerJoin('account', 'account.id', 'tip.sender_id')
      .select([
        'account.address as sender_address',
        'tip.amount',
        'tip.confirmed_at',
        'tip.created_at',
        'tip.failed_at',
        'tip.id',
        'tip.refunded_at',
        'tip.token_address',
      ])
      .where('tip.recipient_id', '=', row.account_id)
      .where('tip.chain_id', '=', row.chain_id)
      .orderBy('tip.created_at', 'asc')
      .execute()
    // Every token a tip tried, since a tip that looked failed may have landed, and every token
    // Tipbot tips in and the chain's fee token, which someone may have sent the account directly.
    const tokens = [
      ...new Set(
        [
          ...tips.map((tip) => tip.token_address),
          ...Tempo.getAllowedTokenAddresses(row.chain_id),
          Tempo.getDefaultTokenAddress(row.chain_id),
        ].map((token) => Address.checksum(token)),
      ),
    ]
    const balances = new Map(
      await Promise.all(
        tokens.map(
          async (token) =>
            [token, (await Actions.token.getBalance(client, { account, token })).amount] as const,
        ),
      ),
    )
    return { balances, tips, tokens }
  }
  // A landed refund marks its tips refunded, so no later refund pays them again. One that leaves
  // confirmed tips to refund in the next batch reopens the account for the cron's next run. It
  // closes an account it left empty, and reopens one that still holds funds from no tip, which stay
  // there for its member to claim or forward, marking it refunded so the cron refunds it again only
  // for a newer tip.
  const finishRefund = async (transactionHash: Hex.Hex | null, left: boolean) => {
    if (transactionHash)
      await db
        .updateTable('tip')
        .set({ refunded_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .where('refund_transaction_hash', '=', transactionHash)
        .where('refunded_at', 'is', null)
        .execute()
    const more = await db
      .selectFrom('tip')
      .select('id')
      .where('recipient_id', '=', row.account_id)
      .where('chain_id', '=', row.chain_id)
      .where('confirmed_at', 'is not', null)
      .where('refunded_at', 'is', null)
      .where('amount', '>', 0)
      .executeTakeFirst()
    if (more) {
      await db
        .updateTable('claimable_account')
        .set({
          sweep_attempted_at: null,
          sweep_transaction_hash: null,
          sweep_valid_before: null,
          updated_at: new Date().toISOString(),
        })
        .where('id', '=', input.id)
        .execute()
      return await reopen()
    }
    if (!left) return await close(transactionHash)
    console.error('Claimable account holds more than its tips, which stays there:', input.id)
    await db
      .updateTable('claimable_account')
      .set({
        refunded_at: new Date().toISOString(),
        sweep_transaction_hash: null,
        sweep_valid_before: null,
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', input.id)
      .execute()
    await reopen()
  }

  // An earlier try's transaction may have landed, so this try checks it before it sends another.
  const previous = await db
    .selectFrom('claimable_account')
    .select(['sweep_kind', 'sweep_transaction_hash', 'sweep_valid_before'])
    .where('id', '=', input.id)
    .executeTakeFirstOrThrow()
  if (previous.sweep_transaction_hash) {
    const hash = previous.sweep_transaction_hash as Hex.Hex
    const receipt = await getTransactionReceipt(client, { hash }).catch((error) => {
      if (error instanceof TransactionReceiptNotFoundError) return null
      throw error
    })
    if (receipt?.status === 'success') {
      if (previous.sweep_kind === 'refund') {
        const { balances } = await load()
        await finishRefund(
          hash,
          [...balances.values()].some((balance) => balance > 0n),
        )
      } else await close(hash)
      return { kind: previous.sweep_kind ?? input.kind, transactionHash: hash, transfers: [] }
    }
    // Its expiring nonce lets it land until `validBefore`, plus 30 seconds for clock skew. A
    // reverted one moved nothing.
    if (!receipt && Date.now() / 1000 <= (previous.sweep_valid_before ?? 0) + 30) return undefined
    await db
      .updateTable('tip')
      .set({ refund_transaction_hash: null, updated_at: new Date().toISOString() })
      .where('refund_transaction_hash', '=', hash)
      .where('refunded_at', 'is', null)
      .execute()
  }
  // This try sends its own transaction.
  await db
    .updateTable('claimable_account')
    .set({
      sweep_kind: input.kind,
      sweep_transaction_hash: null,
      sweep_valid_before: null,
      updated_at: new Date().toISOString(),
    })
    .where('id', '=', input.id)
    .execute()

  const { balances, tips, tokens } = await load()
  // A tip still landing would arrive after the sweep, so the account waits for it.
  if (
    tips.some(
      (tip) =>
        !tip.confirmed_at &&
        !tip.failed_at &&
        new Date(tip.created_at).getTime() > now.getTime() - tipLandingMs,
    )
  )
    return undefined
  // A refund returns what each confirmed tip paid, the only tips known to have landed, once: Tipbot
  // saves no transaction for a tip that failed or never confirmed.
  const refundable = tips.filter(
    (tip) => tip.confirmed_at && !tip.refunded_at && BigInt(tip.amount) > 0n,
  )
  const batch = refundable.slice(0, refundBatchSize)
  const owed = (token: Address.Address) =>
    refundable
      .filter((tip) => Address.isEqual(tip.token_address as Address.Address, token))
      .reduce((total, tip) => total + BigInt(tip.amount), 0n)
  // Less than the confirmed tips means the balance moved, so the refund can't pay them all, moves
  // nothing, and reopens the account, which the cron tries again.
  if (input.kind === 'refund' && tokens.some((token) => balances.get(token)! < owed(token))) {
    console.error('Claimable account balance is less than its tips:', input.id)
    await reopen()
    return undefined
  }
  // More is a payment from no tip Tipbot knows of, such as a tip that looked failed but landed or
  // a token sent to the account directly, which stays in the account rather than going to someone who may not have sent it.
  const left = tokens.some((token) => balances.get(token)! > owed(token))
  const transfers = (
    input.kind === 'forward'
      ? tokens.map((token) => ({ amount: balances.get(token)!, to: input.to, token }))
      : batch.map((tip) => ({
          amount: BigInt(tip.amount),
          to: Address.checksum(tip.sender_address),
          token: Address.checksum(tip.token_address),
        }))
  ).filter((transfer) => transfer.amount > 0n)
  if (!transfers.length) {
    if (input.kind === 'refund') await finishRefund(null, left)
    else await close(null)
    return { kind: input.kind, transactionHash: null, transfers }
  }

  const feePayerPrivateKey = Tempo.getFeePayerPrivateKey(env, row.chain_id)
  if (!feePayerPrivateKey) throw new Error('Tipbot fee payer is not configured.')
  const validBefore = Math.floor(Date.now() / 1000) + 270 // 270 seconds, under an expiring nonce's 300
  const serializedTransaction = await signTransaction(
    client,
    (await prepareTransactionRequest(client, {
      account: Account.fromConfig({
        owners: [
          {
            owner: Account.fromSecp256k1(await AccessKey.decrypt(env, row.key_ciphertext)),
            weight: 1,
          },
        ],
        salt: config.salt,
        threshold: config.threshold,
      }),
      calls: transfers.map((transfer) =>
        Actions.token.transfer.call({
          amount: transfer.amount,
          to: transfer.to,
          token: transfer.token,
        }),
      ),
      chain: Tempo.getChain(row.chain_id),
      feePayer: privateKeyToAccount(feePayerPrivateKey),
      feeToken: Tempo.getDefaultTokenAddress(row.chain_id),
      nonceKey: 'expiring',
      validBefore,
    } as never)) as never,
  )
  const transactionHash = Hash.keccak256(serializedTransaction)
  // Saved before the broadcast, so a try cut off after it checks this transaction instead of
  // paying again.
  await db
    .updateTable('claimable_account')
    .set({
      sweep_transaction_hash: transactionHash,
      sweep_valid_before: validBefore,
      updated_at: new Date().toISOString(),
    })
    .where('id', '=', input.id)
    .execute()
  if (input.kind === 'refund')
    await db
      .updateTable('tip')
      .set({ refund_transaction_hash: transactionHash, updated_at: new Date().toISOString() })
      .where(
        'id',
        'in',
        batch.map((tip) => tip.id),
      )
      .execute()
  const receipt = await sendRawTransactionSync(client, { serializedTransaction })
  if (receipt.status !== 'success') throw new Error('Claimable account sweep reverted.')
  if (input.kind === 'refund') await finishRefund(transactionHash, left)
  else await close(transactionHash)
  return { kind: input.kind, transactionHash, transfers }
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
  const authorization = KeyAuthorization.from({
    account: input.account,
    address: Address.fromPublicKey(Secp256k1.getPublicKey({ privateKey: input.privateKey })),
    chainId: BigInt(input.permissions.chainId),
    expiry: input.permissions.expiry,
    limits: input.permissions.limits,
    scopes: input.permissions.scopes,
    type: 'secp256k1',
  } as never)
  return KeyAuthorization.toRpc(
    KeyAuthorization.from(authorization, {
      signature: Secp256k1.sign({
        payload: KeyAuthorization.getSignPayload(authorization),
        privateKey: input.privateKey,
      }),
    }) as KeyAuthorization.Signed,
  )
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
