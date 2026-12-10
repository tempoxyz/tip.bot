import { env } from 'cloudflare:workers'
import { testClient } from 'hono/testing'
import { HttpResponse, http as mswHttp } from 'msw'
import { Base64, Secp256k1, Signature } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { createClient, http, parseUnits } from 'viem'
import { getGasPrice, sendRawTransactionSync } from 'viem/actions'
import { Account, Actions } from 'viem/tempo'
import { beforeEach, expect, test, vi } from 'vitest'
import { api } from '#/api.ts'
import * as AccessKey from '#/lib/accessKey.ts'
import * as AccountLink from '#/lib/accountLink.ts'
import * as Nanoid from '#/lib/nanoid.ts'
import * as Tempo from '#/lib/tempo.ts'
import * as Tip from '#/lib/tip.ts'
import * as DB from '#db/client.ts'
import type { DB as DB_gen } from '#db/types.gen.ts'
import * as ClaimTest from '#test/claim.ts'
import * as Constants from '#test/constants.ts'
import * as Factory from '#test/factory.ts'
import { server } from '#test/workers.server.ts'

const db = DB.create(env.DB)
const factory = Factory.create(db)
const executionCtx = {
  passThroughOnException: vi.fn(),
  props: {},
  waitUntil: vi.fn(),
}
const client = testClient(api, env, executionCtx)
const claimEnv = { ...env, CLAIMABLE_ACCOUNTS: 'enabled' }
const tempo = createClient({
  chain: Tempo.getChain(Tempo.chainLookup.localnet),
  transport: http(Tempo.getRpcUrl(env, Tempo.chainLookup.localnet)),
})
let providerId = ''

beforeEach(async () => {
  providerId = `T${Nanoid.generate()}`
  vi.restoreAllMocks()
  await factory.workspace.insert({ chain_id: Tempo.chainLookup.localnet, provider_id: providerId })
})

test('sends a tip to a claimable account for a member without a wallet', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`

  const results = [
    await sendTip({ recipientProviderUserId }),
    await sendTip({ recipientProviderUserId }),
  ]
  const claimable = await db
    .selectFrom('claimable_account')
    .innerJoin('account', 'account.id', 'claimable_account.account_id')
    .select(['account.address', 'claimable_account.claimed_at', 'claimable_account.key_address'])
    .execute()
  const recipient = await getClaimableAccount(recipientProviderUserId)

  expect(results).toEqual([
    expect.objectContaining({ claimable: true, ok: true, status: 'sent' }),
    expect.objectContaining({ claimable: true, ok: true, status: 'sent' }),
  ])
  expect(claimable.filter((row) => row.address === recipient.account_address)).toHaveLength(1)
  expect(recipient.claimed_at).toBeNull()
  await expect(
    Actions.token.getBalance(tempo, {
      account: recipient.account_address as `0x${string}`,
      token: Tempo.addressLookup.pathUsd,
    }),
  ).resolves.toEqual(expect.objectContaining({ amount: 20_000n }))
  const pendingTips = await db
    .selectFrom('pending_tip')
    .select('id')
    .where('recipient_provider_user_id', '=', recipientProviderUserId)
    .execute()
  expect(pendingTips).toEqual([])
}, 30_000) // 30 seconds

test('queues tips for a member without a wallet while claimable accounts are off', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`

  const result = await Tip.handleTipRequest(env, {
    amount: 10_000,
    idempotencyKey: `command:${providerId}:${Nanoid.generate()}`,
    memo: null,
    provider: 'slack',
    providerChannelId: Constants.slack.channelId,
    providerId,
    recipientProviderUserId,
    senderProviderUserId: Constants.slack.adminUserId,
  })

  expect(result).toEqual(expect.objectContaining({ ok: true, status: 'queued' }))
})

test('claims a claimable account and connects it', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  // The account pays the claim's fee from its tips.
  await Actions.token.mintSync(tempo, {
    account: Account.fromSecp256k1(env.FEE_PAYER_PRIVATE_KEY_TESTNET),
    amount: parseUnits('10', 6),
    to: claimable.account_address as `0x${string}`,
    token: Tempo.addressLookup.pathUsd,
  })
  const passkey = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
  const tempoId = mockTempoId({ owner: passkey.address })
  const { token } = await createLink(claimable.member_id)

  const start = await client.api.account.link[':token'].start.$get({ param: { token } })
  const link = await client.api.account.link[':token'].$get({ param: { token } })
  const linkJson = await link.json()
  const claim = await client.api.account.link[':token'].claim.$post({ param: { token } })

  expect(start.status).toBe(302)
  expect(start.headers.get('location')).toBe(
    new URL(`/connect/${token}?status=claim`, 'http://localhost').toString(),
  )
  expect(linkJson).toEqual(expect.objectContaining({ claimUrl: tempoId.verificationUri, ok: true }))
  expect(tempoId.claims).toEqual([
    expect.objectContaining({
      access_key: expect.objectContaining({ address: claimable.key_address }),
      account: claimable.account_address,
      chain: Tempo.chainLookup.localnet,
    }),
  ])
  expect(claim.status).toBe(200)
  await expect(claim.json()).resolves.toEqual({ ok: true, status: 'connected' })
  await expect(
    Actions.accounts.getConfigCommitment(tempo, {
      account: claimable.account_address as `0x${string}`,
    }),
  ).resolves.toBe(
    AccountConfig.getCommitment(
      AccountConfig.update(AccountConfig.fromRpc(JSON.parse(claimable.config)), {
        owners: [{ owner: passkey.address, weight: 1 }],
        threshold: 1,
      }),
    ),
  )
  const connected = await db
    .selectFrom('member')
    .innerJoin('provider_identity', 'provider_identity.id', 'member.provider_identity_id')
    .innerJoin('access_key', 'access_key.account_id', 'provider_identity.account_id')
    .innerJoin('claimable_account', 'claimable_account.account_id', 'access_key.account_id')
    .select([
      'access_key.address',
      'access_key.authorization_used_at',
      'claimable_account.claimed_at',
      'provider_identity.account_id',
    ])
    .where('member.id', '=', claimable.member_id)
    .executeTakeFirstOrThrow()
  expect(connected).toEqual({
    account_id: claimable.account_id,
    address: claimable.key_address,
    authorization_used_at: expect.any(String),
    claimed_at: expect.any(String),
  })

  // Tipbot's key stays an access key of the claimed account, which tips from its balance.
  const result = await Tip.handleTipRequest(claimEnv, {
    amount: 1_000,
    idempotencyKey: `command:${providerId}:${Nanoid.generate()}`,
    memo: null,
    provider: 'slack',
    providerChannelId: Constants.slack.channelId,
    providerId,
    recipientProviderUserId: Constants.slack.adminUserId,
    senderProviderUserId: recipientProviderUserId,
  })
  expect(result).toEqual(expect.objectContaining({ ok: true, status: 'sent' }))
}, 60_000) // 60 seconds

test('shows a failed claim and starts a new one', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  const tempoId = mockTempoId({
    error: 'access_denied',
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  const { link, token } = await createLink(claimable.member_id)

  await client.api.account.link[':token'].start.$get({ param: { token } })
  const claim = await client.api.account.link[':token'].claim.$post({ param: { token } })
  const updated = await db
    .selectFrom('account_link_token')
    .select(['claim_device_code_ciphertext', 'used_at'])
    .where('id', '=', link.id)
    .executeTakeFirstOrThrow()
  await client.api.account.link[':token'].start.$get({ param: { token } })

  expect(claim.status).toBe(400)
  await expect(claim.json()).resolves.toEqual({
    message: 'The claim was declined in Tempo ID.',
    ok: false,
  })
  expect(updated).toEqual({ claim_device_code_ciphertext: null, used_at: null })
  expect(tempoId.claims).toHaveLength(2)
})

/**
 * Mocks Tempo ID's claim: a device code for the claim, a pending claim until the owner signs it,
 * and a submit that lands the claim's transaction on the local node.
 */
function mockTempoId(options: { error?: string; owner: `0x${string}` }) {
  const claims: Claim[] = []
  const verificationUri = 'https://id.tempo.xyz/device?user_code=CLAIM-CODE'
  let pending: Awaited<ReturnType<typeof createPending>> | undefined
  let landed = false
  server.use(
    mswHttp.post(new URL('/device/code', env.TEMPO_ID_URL).toString(), async ({ request }) => {
      const body = new URLSearchParams(await request.text())
      const claim = JSON.parse(Base64.toString(body.get('claim') ?? '')) as Claim
      claims.push(claim)
      pending = await createPending(claim, options.owner)
      return HttpResponse.json({
        device_code: Nanoid.generate(),
        expires_in: 600, // 10 minutes
        interval: 3, // 3 seconds
        user_code: 'CLAIM-CODE',
        verification_uri: 'https://id.tempo.xyz/device',
        verification_uri_complete: verificationUri,
      })
    }),
    mswHttp.post(new URL('/oauth2/token', env.TEMPO_ID_URL).toString(), () => {
      if (options.error) return HttpResponse.json({ error: options.error }, { status: 400 })
      if (landed) return HttpResponse.json({ access_token: 'access-token', token_type: 'Bearer' })
      const { digest, expires_at, id, transaction } = pending!
      return HttpResponse.json(
        {
          claim: { digest, expires_at, id, transaction },
          error: 'claim_pending',
          field: 'claim',
          reason: 'claim_pending',
        },
        { status: 400 },
      )
    }),
    mswHttp.post(new URL('/v1/account/claim', env.TEMPO_ID_URL).toString(), async ({ request }) => {
      const body = (await request.json()) as { id: string; signature: `0x${string}` }
      if (!pending || body.id !== pending.id)
        return HttpResponse.json(
          { error: 'invalid_request', reason: 'claim_expired' },
          { status: 400 },
        )
      const receipt = await sendRawTransactionSync(tempo, {
        serializedTransaction: TxEnvelopeTempo.serialize(pending.envelope, {
          signature: SignatureEnvelope.from({
            account: pending.account,
            config: pending.config,
            signatures: [SignatureEnvelope.from(Signature.fromHex(body.signature))],
          }),
        }),
      })
      if (receipt.status !== 'success')
        return HttpResponse.json({ error: 'claim_failed' }, { status: 500 })
      landed = true
      return HttpResponse.json({
        access_key: null,
        account: pending.account,
        chain_id: Tempo.chainLookup.localnet,
        transaction_hash: receipt.transactionHash,
      })
    }),
  )
  return { claims, verificationUri }
}

type Claim = {
  access_key: {
    address: `0x${string}`
    expiry: number
    limits: { limit: string; period: number; token: `0x${string}` }[]
    scopes: { address: `0x${string}`; selector: `0x${string}` }[]
  }
  account: `0x${string}`
  chain: number
  config: {
    owners: { owner: `0x${string}`; weight: number }[]
    salt: `0x${string}`
    threshold: number
  }
}

async function createPending(claim: Claim, owner: `0x${string}`) {
  const config = AccountConfig.from(claim.config)
  const pending = ClaimTest.createPending({
    calls: ClaimTest.getCalls({
      config,
      keyAddress: claim.access_key.address,
      owner,
      permissions: {
        chainId: claim.chain,
        expiry: claim.access_key.expiry,
        limits: claim.access_key.limits.map((limit) => ({ ...limit, limit: BigInt(limit.limit) })),
        scopes: claim.access_key.scopes,
      },
    }),
    chainId: claim.chain,
    config,
    maxFeePerGas: (await getGasPrice(tempo)) * 2n,
  })
  return { ...pending, account: AccountConfig.getAddress(config), config }
}

async function connectSender() {
  const workspace = await getWorkspace()
  const root = Account.fromSecp256k1(Constants.tip.senderRootPrivateKey)
  const account =
    (await db
      .selectFrom('account')
      .selectAll()
      .where('address', '=', root.address)
      .executeTakeFirst()) ?? (await factory.account.insert({ address: root.address }))
  await insertMember({
    account_id: account.id,
    provider_user_id: Constants.slack.adminUserId,
    workspace_id: workspace.id,
  })
  const accessKey = AccessKey.generate()
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() // 30 days
  await db.deleteFrom('access_key').where('account_id', '=', account.id).execute()
  await factory.access_key.insert({
    account_id: account.id,
    address: accessKey.address,
    authorization: JSON.stringify(
      await AccountLink.signKeyAuthorization(root, {
        accessKeyAddress: accessKey.address,
        chainId: Tempo.chainLookup.localnet,
        expiresAt,
        tokenAddress: Tempo.addressLookup.pathUsd,
      }),
    ),
    chain_id: Tempo.chainLookup.localnet,
    ciphertext: await AccessKey.encrypt(env, accessKey.privateKey),
    expires_at: expiresAt,
    token_address: Tempo.addressLookup.pathUsd,
  })
}

async function createLink(memberId: string) {
  const token = Nanoid.generate()
  const accessKey = AccessKey.generate()
  const link = await factory.account_link_token.insert({
    access_key_address: accessKey.address,
    access_key_ciphertext: await AccessKey.encrypt(env, accessKey.privateKey),
    access_key_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), // 30 days
    access_key_public_key: accessKey.publicKey,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(), // 10 minutes
    member_id: memberId,
    token_hash: await AccountLink.hashToken(env, token),
  })
  return { link, token }
}

async function getClaimableAccount(providerUserId: string) {
  const workspace = await getWorkspace()
  return await db
    .selectFrom('claimable_account')
    .innerJoin('account', 'account.id', 'claimable_account.account_id')
    .innerJoin('member', 'member.provider_identity_id', 'claimable_account.provider_identity_id')
    .selectAll('claimable_account')
    .select(['account.address as account_address', 'member.id as member_id'])
    .where('member.workspace_id', '=', workspace.id)
    .where('member.provider_user_id', '=', providerUserId)
    .executeTakeFirstOrThrow()
}

async function getWorkspace() {
  return await db
    .selectFrom('workspace')
    .selectAll()
    .where('provider_id', '=', providerId)
    .executeTakeFirstOrThrow()
}

async function insertMember(
  attrs: Partial<DB_gen.Insertable.member> &
    Pick<DB_gen.Insertable.member, 'provider_user_id' | 'workspace_id'> & { account_id: string },
) {
  const { account_id, ...member } = attrs
  const workspace = await db
    .selectFrom('workspace')
    .select(['provider', 'provider_id'])
    .where('id', '=', member.workspace_id)
    .executeTakeFirstOrThrow()
  const identity = await factory.provider_identity.insert({
    account_id,
    provider: workspace.provider,
    provider_user_id: member.provider_user_id,
    provider_workspace_id: workspace.provider_id,
  })
  return await factory.member.insert({ ...member, provider_identity_id: identity.id })
}

async function sendTip(input: { recipientProviderUserId: string }) {
  return await Tip.handleTipRequest(claimEnv, {
    amount: 10_000,
    idempotencyKey: `command:${providerId}:${Nanoid.generate()}`,
    memo: null,
    provider: 'slack',
    providerChannelId: Constants.slack.channelId,
    providerId,
    recipientProviderUserId: input.recipientProviderUserId,
    senderProviderUserId: Constants.slack.adminUserId,
  })
}
