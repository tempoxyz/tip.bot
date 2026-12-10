import { env } from 'cloudflare:workers'
import { testClient } from 'hono/testing'
import { HttpResponse, http as mswHttp, passthrough } from 'msw'
import { Base64, Secp256k1, Signature } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { createClient, http, parseUnits } from 'viem'
import { getGasPrice, getTransactionReceipt, sendRawTransactionSync } from 'viem/actions'
import { Account, Actions } from 'viem/tempo'
import { beforeEach, expect, test, vi } from 'vitest'
import { api } from '#/api.ts'
import { sweepClaimableAccounts } from '#/crons/claim.ts'
import * as AccessKey from '#/lib/accessKey.ts'
import * as AccountLink from '#/lib/accountLink.ts'
import * as Claim from '#/lib/claim.ts'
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
}, 30_000) // 30 seconds

test('connects a claim that landed when its poll failed', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await fundClaimableAccount(claimable.account_address)
  const options: TempoIdOptions = {
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  }
  const tempoId = mockTempoId(options)
  const { token } = await createLink(claimable.member_id)
  await client.api.account.link[':token'].start.$get({ param: { token } })
  // Tempo ID broadcast the claim, then its device code failed before Tipbot polled it again.
  await tempoId.land(
    Claim.sign(
      await AccessKey.decrypt(env, claimable.key_ciphertext),
      tempoId.getPending()!.digest,
    ),
  )
  options.error = 'expired_token'

  const claim = await client.api.account.link[':token'].claim.$post({ param: { token } })

  expect(claim.status).toBe(200)
  await expect(claim.json()).resolves.toEqual({ ok: true, status: 'connected' })
  await expect(getConnectedAccountId(claimable.member_id)).resolves.toBe(claimable.account_id)
}, 60_000) // 60 seconds

test('connects a claim that landed without its link on the next link', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await fundClaimableAccount(claimable.account_address)
  const tempoId = mockTempoId({
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  const first = await createLink(claimable.member_id)
  await client.api.account.link[':token'].start.$get({ param: { token: first.token } })
  await tempoId.land(
    Claim.sign(
      await AccessKey.decrypt(env, claimable.key_ciphertext),
      tempoId.getPending()!.digest,
    ),
  )
  const { token } = await createLink(claimable.member_id)

  const start = await client.api.account.link[':token'].start.$get({ param: { token } })

  expect(start.status).toBe(302)
  expect(start.headers.get('location')).toBe(`/connect/${token}?status=connected`)
  expect(tempoId.claims).toHaveLength(1)
  await expect(getConnectedAccountId(claimable.member_id)).resolves.toBe(claimable.account_id)
  await expect(
    db
      .selectFrom('claimable_account')
      .select('claimed_at')
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ claimed_at: expect.any(String) })
}, 60_000) // 60 seconds

test("polls a claim at Tempo ID's interval and slows down when asked", async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  const tempoId = mockTempoId({
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
    slowDown: true,
  })
  const { link, token } = await createLink(claimable.member_id)
  await client.api.account.link[':token'].start.$get({ param: { token } })

  const first = await client.api.account.link[':token'].claim.$post({ param: { token } })
  const second = await client.api.account.link[':token'].claim.$post({ param: { token } })

  await expect(first.json()).resolves.toEqual({ interval: 8, ok: true, status: 'pending' })
  // The second poll comes within the interval, so Tipbot answers it without polling Tempo ID.
  await expect(second.json()).resolves.toEqual({ interval: 8, ok: true, status: 'pending' })
  expect(tempoId.polls()).toBe(1)
  await expect(
    db
      .selectFrom('account_link_token')
      .select('claim_interval')
      .where('id', '=', link.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ claim_interval: 8 })
}, 30_000) // 30 seconds

test("starts no claim from a link on another chain than the account's", async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  const tempoId = mockTempoId({
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  // The member connects from a workspace on another chain, where their passkey doesn't control the
  // claimed account.
  const workspace = await factory.workspace.insert({
    chain_id: Tempo.chainLookup.testnet,
    provider_id: `T${Nanoid.generate()}`,
  })
  const member = await factory.member.insert({
    provider_identity_id: claimable.provider_identity_id,
    provider_user_id: recipientProviderUserId,
    workspace_id: workspace.id,
  })
  const { link, token } = await createLink(member.id)
  // The link starts Tempo ID's sign-in instead, whose session object the mock doesn't reach.
  vi.spyOn(console, 'error').mockImplementation(() => {})

  const start = await client.api.account.link[':token'].start.$get({ param: { token } })

  expect(start.headers.get('location') ?? '').not.toContain('status=claim')
  expect(tempoId.claims).toEqual([])
  await expect(
    db
      .selectFrom('account_link_token')
      .select('claimable_account_id')
      .where('id', '=', link.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ claimable_account_id: null })
}, 30_000) // 30 seconds

test('queues a tip across networks for a member without a wallet', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  // The member's workspace, such as one in Slack Connect, is on another chain than the tip.
  const workspace = await factory.workspace.insert({
    chain_id: Tempo.chainLookup.testnet,
    provider_id: `T${Nanoid.generate()}`,
  })

  const result = await Tip.handleTipRequest(claimEnv, {
    amount: 10_000,
    idempotencyKey: `command:${providerId}:${Nanoid.generate()}`,
    memo: null,
    provider: 'slack',
    providerChannelId: Constants.slack.channelId,
    providerId,
    recipientProviderUserId,
    recipientProviderWorkspaceId: workspace.provider_id,
    senderProviderUserId: Constants.slack.adminUserId,
  })

  expect(result).toEqual(expect.objectContaining({ ok: true, status: 'queued' }))
  const accounts = await db
    .selectFrom('claimable_account')
    .innerJoin('member', 'member.provider_identity_id', 'claimable_account.provider_identity_id')
    .select('claimable_account.id')
    .where('member.workspace_id', '=', workspace.id)
    .where('member.provider_user_id', '=', recipientProviderUserId)
    .execute()
  expect(accounts).toEqual([])
}, 30_000) // 30 seconds

test("keeps a claim's device code while its onchain check fails", async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  const options: TempoIdOptions = {
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  }
  const tempoId = mockTempoId(options)
  const { link, token } = await createLink(claimable.member_id)
  await client.api.account.link[':token'].start.$get({ param: { token } })
  await tempoId.land(
    Claim.sign(
      await AccessKey.decrypt(env, claimable.key_ciphertext),
      tempoId.getPending()!.digest,
    ),
  )
  options.error = 'expired_token'
  let rpcDown = true
  const rpcUrl = Tempo.getRpcUrl(env, Tempo.chainLookup.localnet)
  if (!rpcUrl) throw new Error('Localnet has no RPC URL.')
  server.use(
    mswHttp.post(rpcUrl, () =>
      rpcDown ? HttpResponse.json({ error: 'unavailable' }, { status: 503 }) : passthrough(),
    ),
  )
  vi.spyOn(console, 'error').mockImplementation(() => {})

  const down = await client.api.account.link[':token'].claim.$post({ param: { token } })
  const kept = await db
    .selectFrom('account_link_token')
    .select('claim_device_code_ciphertext')
    .where('id', '=', link.id)
    .executeTakeFirstOrThrow()
  rpcDown = false
  // The next poll comes after Tempo ID's interval.
  await db
    .updateTable('account_link_token')
    .set({ claim_polled_at: null })
    .where('id', '=', link.id)
    .execute()
  const up = await client.api.account.link[':token'].claim.$post({ param: { token } })

  await expect(down.json()).resolves.toEqual({ interval: 3, ok: true, status: 'pending' })
  expect(kept.claim_device_code_ciphertext).not.toBeNull()
  await expect(up.json()).resolves.toEqual({ ok: true, status: 'connected' })
  await expect(getConnectedAccountId(claimable.member_id)).resolves.toBe(claimable.account_id)
}, 60_000) // 60 seconds

test('starts no claim when the member skips it', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  const tempoId = mockTempoId({
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  const { link, token } = await createLink(claimable.member_id)
  // The link starts Tempo ID's sign-in instead, whose session object the mock doesn't reach.
  vi.spyOn(console, 'error').mockImplementation(() => {})

  const start = await api.request(
    `/api/account/link/${token}/start?claim=skip`,
    undefined,
    env,
    executionCtx,
  )

  expect(start.headers.get('location') ?? '').not.toContain('status=claim')
  expect(tempoId.claims).toEqual([])
  await expect(
    db
      .selectFrom('account_link_token')
      .select(['claim_device_code_ciphertext', 'claimable_account_id'])
      .where('id', '=', link.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ claim_device_code_ciphertext: null, claimable_account_id: null })
}, 30_000) // 30 seconds

test('refunds the tips of a claimable account once its pending-tip window ends', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  const sender = Account.fromSecp256k1(Constants.tip.senderRootPrivateKey).address
  const before = await getBalance(sender)
  await expireClaimableAccount(claimable.id)

  await sweepClaimableAccounts(env)

  await expect(getBalance(sender)).resolves.toBe(before + 20_000n)
  await expect(getBalance(claimable.account_address)).resolves.toBe(0n)
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['sweep_kind', 'sweep_transaction_hash', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({
    sweep_kind: 'refund',
    sweep_transaction_hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    swept_at: expect.any(String),
  })

  // The next tip opens a new claimable account.
  await sendTip({ recipientProviderUserId })
  const next = await getClaimableAccount(recipientProviderUserId)
  expect(next.id).not.toBe(claimable.id)
}, 60_000) // 60 seconds

test('forwards a claimable account to the wallet its member connected instead', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  const wallet = await factory.account.insert({
    address: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  await db
    .updateTable('provider_identity')
    .set({ account_id: wallet.id })
    .where('id', '=', claimable.provider_identity_id)
    .execute()
  await db
    .updateTable('claimable_account')
    .set({ tipped_at: new Date(Date.now() - Claim.tipGraceMs).toISOString() })
    .where('id', '=', claimable.id)
    .execute()

  await sweepClaimableAccounts(env)

  await expect(getBalance(wallet.address)).resolves.toBe(10_000n)
  await expect(getBalance(claimable.account_address)).resolves.toBe(0n)
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['sweep_kind', 'sweep_transaction_hash'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({
    sweep_kind: 'forward',
    sweep_transaction_hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
  })
}, 60_000) // 60 seconds

test('holds a refund while a new tip extends the pending-tip window', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await expireClaimableAccount(claimable.id)

  await sendTip({ recipientProviderUserId })
  await sweepClaimableAccounts(env)
  const swept = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(swept).toBeUndefined()
  await expect(getBalance(claimable.account_address)).resolves.toBe(20_000n)
  const row = await db
    .selectFrom('claimable_account')
    .select(['expires_at', 'swept_at'])
    .where('id', '=', claimable.id)
    .executeTakeFirstOrThrow()
  expect(row.swept_at).toBeNull()
  expect(new Date(row.expires_at).getTime()).toBeGreaterThan(Date.now())
}, 60_000) // 60 seconds

test('waits for a tip still landing and tries the account again after 10 minutes', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await expireClaimableAccount(claimable.id)
  const tips = await db
    .selectFrom('tip')
    .select(['confirmed_at', 'id'])
    .where('recipient_id', '=', claimable.account_id)
    .execute()
  // The tip's confirmation hasn't come back yet.
  await db
    .updateTable('tip')
    .set({ confirmed_at: null })
    .where('recipient_id', '=', claimable.account_id)
    .execute()
  const getRow = () =>
    db
      .selectFrom('claimable_account')
      .select(['sweep_attempted_at', 'sweep_started_at', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow()

  await sweepClaimableAccounts(env)
  const waiting = await getRow()
  for (const tip of tips)
    await db
      .updateTable('tip')
      .set({ confirmed_at: tip.confirmed_at })
      .where('id', '=', tip.id)
      .execute()
  await sweepClaimableAccounts(env)
  const backingOff = await getRow()
  await db
    .updateTable('claimable_account')
    .set({
      sweep_attempted_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(), // 10 minutes ago
      sweep_started_at: new Date(Date.now() - Claim.sweepLeaseMs).toISOString(),
    })
    .where('id', '=', claimable.id)
    .execute()
  await sweepClaimableAccounts(env)

  expect(waiting).toEqual({
    sweep_attempted_at: expect.any(String),
    sweep_started_at: expect.any(String),
    swept_at: null,
  })
  expect(backingOff).toEqual(waiting)
  await expect(getRow()).resolves.toEqual({
    sweep_attempted_at: expect.any(String),
    sweep_started_at: expect.any(String),
    swept_at: expect.any(String),
  })
  await expect(getBalance(claimable.account_address)).resolves.toBe(0n)
}, 60_000) // 60 seconds

test('marks an account claimed onchain without its link as claimed', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await fundClaimableAccount(claimable.account_address)
  const tempoId = mockTempoId({
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  const { token } = await createLink(claimable.member_id)
  await client.api.account.link[':token'].start.$get({ param: { token } })
  await tempoId.land(
    Claim.sign(
      await AccessKey.decrypt(env, claimable.key_ciphertext),
      tempoId.getPending()!.digest,
    ),
  )
  await expireClaimableAccount(claimable.id)
  const balance = await getBalance(claimable.account_address)

  await sweepClaimableAccounts(env)

  await expect(
    db
      .selectFrom('claimable_account')
      .select(['claimed_at', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ claimed_at: expect.any(String), swept_at: null })
  await expect(getBalance(claimable.account_address)).resolves.toBe(balance)
}, 60_000) // 60 seconds

test('queues tips for a member who claimed an account and disconnected it', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await db
    .updateTable('claimable_account')
    .set({ claimed_at: new Date().toISOString() })
    .where('id', '=', claimable.id)
    .execute()

  const result = await sendTip({ recipientProviderUserId })

  expect(result).toEqual(expect.objectContaining({ ok: true, status: 'queued' }))
  const accounts = await db
    .selectFrom('claimable_account')
    .select('id')
    .where('provider_identity_id', '=', claimable.provider_identity_id)
    .execute()
  expect(accounts).toEqual([{ id: claimable.id }])
}, 30_000) // 30 seconds

test("checks a sweep's recorded transaction before it sends another", async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await expireClaimableAccount(claimable.id)
  const swept = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })
  // The try was cut off after its transaction landed, and its lease ended.
  await db
    .updateTable('claimable_account')
    .set({
      sweep_started_at: new Date(Date.now() - Claim.sweepLeaseMs).toISOString(),
      swept_at: null,
    })
    .where('id', '=', claimable.id)
    .execute()
  await db
    .updateTable('tip')
    .set({ refunded_at: null })
    .where('recipient_id', '=', claimable.account_id)
    .execute()
  const sender = Account.fromSecp256k1(Constants.tip.senderRootPrivateKey).address
  const balance = await getBalance(sender)

  const again = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(swept?.transactionHash).toMatch(/^0x[0-9a-f]{64}$/)
  // The hash saved before the broadcast is the one that landed.
  await expect(
    getTransactionReceipt(tempo, { hash: swept!.transactionHash! }),
  ).resolves.toMatchObject({ status: 'success', transactionHash: swept!.transactionHash })
  expect(again).toEqual({ kind: 'refund', transactionHash: swept!.transactionHash, transfers: [] })
  await expect(getBalance(sender)).resolves.toBe(balance)
  await expect(
    db
      .selectFrom('tip')
      .select('refunded_at')
      .where('recipient_id', '=', claimable.account_id)
      .execute(),
  ).resolves.toEqual([{ refunded_at: expect.any(String) }])
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['sweep_transaction_hash', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({
    sweep_transaction_hash: swept!.transactionHash,
    swept_at: expect.any(String),
  })
}, 60_000) // 60 seconds

test('waits for a recorded transaction that may still land before it sends another', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await expireClaimableAccount(claimable.id)
  // A try saved its transaction and was cut off, maybe before its broadcast.
  const record = (validBefore: number) =>
    db
      .updateTable('claimable_account')
      .set({
        sweep_kind: 'refund',
        sweep_started_at: new Date(Date.now() - Claim.sweepLeaseMs).toISOString(),
        sweep_transaction_hash: `0x${'ab'.repeat(32)}`,
        sweep_valid_before: validBefore,
      })
      .where('id', '=', claimable.id)
      .execute()
  const sender = Account.fromSecp256k1(Constants.tip.senderRootPrivateKey).address
  const before = await getBalance(sender)

  await record(Math.floor(Date.now() / 1000) + 60) // 60 seconds from now
  const waiting = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })
  await record(Math.floor(Date.now() / 1000) - 60) // 60 seconds ago
  const swept = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(waiting).toBeUndefined()
  expect(swept?.transactionHash).toMatch(/^0x[0-9a-f]{64}$/)
  expect(swept?.transactionHash).not.toBe(`0x${'ab'.repeat(32)}`)
  await expect(getBalance(sender)).resolves.toBe(before + 10_000n)
  await expect(getBalance(claimable.account_address)).resolves.toBe(0n)
}, 60_000) // 60 seconds

test('retries a sweep cut off while a newer account is open', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await expireClaimableAccount(claimable.id)
  // A try retired the account and was cut off before it sent anything.
  await db
    .updateTable('claimable_account')
    .set({
      sweep_kind: 'refund',
      sweep_started_at: new Date(Date.now() - Claim.sweepLeaseMs).toISOString(),
    })
    .where('id', '=', claimable.id)
    .execute()
  await sendTip({ recipientProviderUserId })
  const next = await getClaimableAccount(recipientProviderUserId)

  await sweepClaimableAccounts(env)

  expect(next.id).not.toBe(claimable.id)
  await expect(getBalance(claimable.account_address)).resolves.toBe(0n)
  await expect(getBalance(next.account_address)).resolves.toBe(10_000n)
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['id', 'swept_at'])
      .where('id', 'in', [claimable.id, next.id])
      .orderBy('created_at', 'asc')
      .execute(),
  ).resolves.toEqual([
    { id: claimable.id, swept_at: expect.any(String) },
    { id: next.id, swept_at: null },
  ])
}, 60_000) // 60 seconds

test('refunds each tip once and keeps the rest of a claimable account for its member', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  // Someone else paid the account too.
  await fundClaimableAccount(claimable.account_address)
  await expireClaimableAccount(claimable.id)
  const sender = Account.fromSecp256k1(Constants.tip.senderRootPrivateKey).address
  const before = await getBalance(sender)
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const getRow = () =>
    db
      .selectFrom('claimable_account')
      .select(['refunded_at', 'sweep_attempted_at', 'sweep_started_at', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow()

  const refunded = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(refunded?.transfers).toEqual([{ amount: 10_000n, to: sender, token: expect.any(String) }])
  expect(error).toHaveBeenCalledWith(
    'Claimable account holds more than its tips, which stays there:',
    claimable.id,
  )
  await expect(getBalance(sender)).resolves.toBe(before + 10_000n)
  await expect(getBalance(claimable.account_address)).resolves.toBe(parseUnits('10', 6))
  // The account stays open for its member, and its tip is refunded.
  await expect(getRow()).resolves.toEqual({
    refunded_at: expect.any(String),
    sweep_attempted_at: null,
    sweep_started_at: null,
    swept_at: null,
  })
  await expect(
    db
      .selectFrom('tip')
      .select(['refund_transaction_hash', 'refunded_at'])
      .where('recipient_id', '=', claimable.account_id)
      .execute(),
  ).resolves.toEqual([
    { refund_transaction_hash: refunded!.transactionHash, refunded_at: expect.any(String) },
  ])

  // The cron leaves the rest, and another refund pays nobody twice.
  await sweepClaimableAccounts(env)
  await expect(getRow()).resolves.toMatchObject({ sweep_attempted_at: null, swept_at: null })
  await expect(Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })).resolves.toEqual({
    kind: 'refund',
    transactionHash: null,
    transfers: [],
  })
  await expect(getBalance(sender)).resolves.toBe(before + 10_000n)

  // A newer tip lands in the account, and the cron refunds only that one.
  await sendTip({ recipientProviderUserId })
  await expect(getClaimableAccount(recipientProviderUserId)).resolves.toMatchObject({
    id: claimable.id,
  })
  await db
    .updateTable('claimable_account')
    .set({ refunded_at: new Date(Date.now() - 2 * Claim.tipGraceMs).toISOString() })
    .where('id', '=', claimable.id)
    .execute()
  await expireClaimableAccount(claimable.id)
  await sweepClaimableAccounts(env)
  await expect(getBalance(sender)).resolves.toBe(before + 10_000n)
  await expect(getBalance(claimable.account_address)).resolves.toBe(parseUnits('10', 6))
  await expect(getRow()).resolves.toMatchObject({ sweep_started_at: null, swept_at: null })

  // The member connects a wallet, which takes the rest.
  const wallet = await factory.account.insert({
    address: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  const forwarded = await Claim.sweep(env, db, {
    id: claimable.id,
    kind: 'forward',
    to: wallet.address as `0x${string}`,
  })

  expect(forwarded?.transactionHash).toMatch(/^0x[0-9a-f]{64}$/)
  await expect(getBalance(wallet.address)).resolves.toBe(parseUnits('10', 6))
  await expect(getBalance(claimable.account_address)).resolves.toBe(0n)
  await expect(getRow()).resolves.toMatchObject({ swept_at: expect.any(String) })
}, 60_000) // 60 seconds

test('refunds the tips of a claimable account in batches', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  // More tips than one refund pays, each of 1,000, which a payment funds with more besides.
  const { id: _, ...tip } = await db
    .selectFrom('tip')
    .selectAll()
    .where('recipient_id', '=', claimable.account_id)
    .executeTakeFirstOrThrow()
  const count = 2 * Claim.refundBatchSize + 19
  // One row at a time, within D1's bound parameters per query.
  for (let index = 0; index < count; index++)
    await db
      .insertInto('tip')
      .values({ ...tip, amount: 1_000, id: Nanoid.generate(), idempotency_key: Nanoid.generate() })
      .execute()
  await fundClaimableAccount(claimable.account_address)
  await expireClaimableAccount(claimable.id)
  const sender = Account.fromSecp256k1(Constants.tip.senderRootPrivateKey).address
  const before = await getBalance(sender)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const getRow = () =>
    db
      .selectFrom('claimable_account')
      .select(['refunded_at', 'sweep_attempted_at', 'sweep_started_at', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow()
  const getRefunded = async () =>
    (
      await db
        .selectFrom('tip')
        .select('id')
        .where('recipient_id', '=', claimable.account_id)
        .where('refunded_at', 'is not', null)
        .execute()
    ).length

  const first = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(first?.transfers).toHaveLength(Claim.refundBatchSize)
  await expect(getRefunded()).resolves.toBe(Claim.refundBatchSize)
  // The account reopens for the cron's next run, which refunds the next batch.
  await expect(getRow()).resolves.toEqual({
    refunded_at: null,
    sweep_attempted_at: null,
    sweep_started_at: null,
    swept_at: null,
  })
  await sweepClaimableAccounts(env)
  await expect(getRefunded()).resolves.toBe(2 * Claim.refundBatchSize)

  const last = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(last?.transfers).toHaveLength(count + 1 - 2 * Claim.refundBatchSize)
  await expect(getRefunded()).resolves.toBe(count + 1)
  await expect(getBalance(sender)).resolves.toBe(before + 10_000n + BigInt(count) * 1_000n)
  await expect(getBalance(claimable.account_address)).resolves.toBe(
    parseUnits('10', 6) - BigInt(count) * 1_000n,
  )
  await expect(getRow()).resolves.toMatchObject({ refunded_at: expect.any(String), swept_at: null })
  await expect(Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })).resolves.toEqual({
    kind: 'refund',
    transactionHash: null,
    transfers: [],
  })
}, 120_000) // 120 seconds

test('refunds a claimable account and keeps a token sent to it without a tip', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  // Someone sent the account a token that no tip paid in.
  await sendAlphaUsd(claimable.account_address)
  await expireClaimableAccount(claimable.id)
  const sender = Account.fromSecp256k1(Constants.tip.senderRootPrivateKey).address
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})

  const refunded = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(refunded?.transfers).toEqual([
    { amount: 10_000n, to: sender, token: Tempo.addressLookup.pathUsd },
  ])
  expect(error).toHaveBeenCalledWith(
    'Claimable account holds more than its tips, which stays there:',
    claimable.id,
  )
  await expect(getBalance(claimable.account_address)).resolves.toBe(0n)
  await expect(getBalance(claimable.account_address, Tempo.addressLookup.alphaUsd)).resolves.toBe(
    5_000n,
  )
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['refunded_at', 'sweep_started_at', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ refunded_at: expect.any(String), sweep_started_at: null, swept_at: null })
}, 60_000) // 60 seconds

test('forwards a token sent to a claimable account without a tip with its tips', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await sendAlphaUsd(claimable.account_address)
  await expireClaimableAccount(claimable.id)
  const wallet = Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address

  const forwarded = await Claim.sweep(env, db, { id: claimable.id, kind: 'forward', to: wallet })

  expect(forwarded?.transfers).toEqual([
    { amount: 10_000n, to: wallet, token: Tempo.addressLookup.pathUsd },
    { amount: 5_000n, to: wallet, token: Tempo.addressLookup.alphaUsd },
  ])
  await expect(getBalance(wallet)).resolves.toBe(10_000n)
  await expect(getBalance(wallet, Tempo.addressLookup.alphaUsd)).resolves.toBe(5_000n)
  await expect(getBalance(claimable.account_address, Tempo.addressLookup.alphaUsd)).resolves.toBe(
    0n,
  )
  await expect(
    db
      .selectFrom('claimable_account')
      .select('swept_at')
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ swept_at: expect.any(String) })
}, 60_000) // 60 seconds

test('refuses a claim of an account that a sweep leased while the claim polled', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  // A refund leases the account while Tempo ID answers the claim's poll.
  const tempoId = mockTempoId({
    async onPoll() {
      await db
        .updateTable('claimable_account')
        .set({ sweep_kind: 'refund', sweep_started_at: new Date().toISOString() })
        .where('id', '=', claimable.id)
        .execute()
    },
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  const { token } = await createLink(claimable.member_id)
  await client.api.account.link[':token'].start.$get({ param: { token } })

  const claim = await client.api.account.link[':token'].claim.$post({ param: { token } })

  expect(claim.status).toBe(400)
  await expect(claim.json()).resolves.toEqual({
    message: 'This account is closing, so it can no longer be claimed.',
    ok: false,
  })
  expect(tempoId.polls()).toBe(1)
  // Tipbot's key signed nothing, so the account keeps its configuration.
  expect(
    BigInt(
      await Actions.accounts.getConfigCommitment(tempo, {
        account: claimable.account_address as `0x${string}`,
      }),
    ),
  ).toBe(0n)
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['claim_started_at', 'claimed_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ claim_started_at: null, claimed_at: null })
}, 30_000) // 30 seconds

test('holds a sweep while a claim reserves its account', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await expireClaimableAccount(claimable.id)
  const reserve = (at: Date) =>
    db
      .updateTable('claimable_account')
      .set({ claim_started_at: at.toISOString() })
      .where('id', '=', claimable.id)
      .execute()
  await reserve(new Date())

  const held = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(held).toBeUndefined()
  await expect(getBalance(claimable.account_address)).resolves.toBe(10_000n)
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['sweep_started_at', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ sweep_started_at: null, swept_at: null })

  // A claim cut off frees the account once its reservation ends.
  await reserve(new Date(Date.now() - Claim.claimLeaseMs))
  const refunded = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(refunded?.transactionHash).toMatch(/^0x[0-9a-f]{64}$/)
  await expect(getBalance(claimable.account_address)).resolves.toBe(0n)
}, 60_000) // 60 seconds

test('reopens an account whose balance is less than its tips', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  // The account's balance moved, so it no longer covers its tip.
  await db
    .updateTable('tip')
    .set({ amount: 20_000 })
    .where('recipient_id', '=', claimable.account_id)
    .execute()
  await expireClaimableAccount(claimable.id)
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})

  const swept = await Claim.sweep(env, db, { id: claimable.id, kind: 'refund' })

  expect(swept).toBeUndefined()
  expect(error).toHaveBeenCalledWith(
    'Claimable account balance is less than its tips:',
    claimable.id,
  )
  await expect(getBalance(claimable.account_address)).resolves.toBe(10_000n)
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['sweep_started_at', 'sweep_transaction_hash', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ sweep_started_at: null, sweep_transaction_hash: null, swept_at: null })
  // New tips still land in the reopened account.
  await sendTip({ recipientProviderUserId })
  await expect(getClaimableAccount(recipientProviderUserId)).resolves.toMatchObject({
    id: claimable.id,
  })
}, 60_000) // 60 seconds

test('extends the account that concurrent tips share', async () => {
  const identity = await factory.provider_identity.insert({
    provider_user_id: `U${Nanoid.generate()}`,
    provider_workspace_id: providerId,
  })
  const expiresAt = (days: number) =>
    new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()

  const accounts = await Promise.all([
    Claim.getOrCreate(env, db, {
      chainId: Tempo.chainLookup.localnet,
      expiresAt: expiresAt(1), // 1 day
      providerIdentityId: identity.id,
    }),
    Claim.getOrCreate(env, db, {
      chainId: Tempo.chainLookup.localnet,
      expiresAt: expiresAt(2), // 2 days
      providerIdentityId: identity.id,
    }),
  ])

  expect(accounts[0]?.id).toBe(accounts[1]?.id)
  const rows = await db
    .selectFrom('claimable_account')
    .select(['expires_at', 'id'])
    .where('provider_identity_id', '=', identity.id)
    .execute()
  expect(rows).toHaveLength(1)
  expect(new Date(rows[0]!.expires_at).getTime()).toBeGreaterThan(Date.now() + 24 * 60 * 60 * 1000)
}, 30_000) // 30 seconds

test('starts no claim of an account a sweep retired', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  await db
    .updateTable('claimable_account')
    .set({ sweep_kind: 'refund', sweep_started_at: new Date().toISOString() })
    .where('id', '=', claimable.id)
    .execute()
  const tempoId = mockTempoId({
    owner: Account.fromSecp256k1(Secp256k1.randomPrivateKey()).address,
  })
  const { link, token } = await createLink(claimable.member_id)
  // The link starts Tempo ID's sign-in instead, whose session object the mock doesn't reach.
  vi.spyOn(console, 'error').mockImplementation(() => {})

  const start = await client.api.account.link[':token'].start.$get({ param: { token } })

  expect(start.headers.get('location') ?? '').not.toContain('status=claim')
  expect(tempoId.claims).toEqual([])
  await expect(
    db
      .selectFrom('account_link_token')
      .select('claimable_account_id')
      .where('id', '=', link.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ claimable_account_id: null })
}, 30_000) // 30 seconds

test('sends no tip to an account a member claimed on another chain', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimed = await getClaimableAccount(recipientProviderUserId)
  // The member claimed the account on another chain, so it is their wallet there alone.
  await db
    .updateTable('claimable_account')
    .set({ chain_id: Tempo.chainLookup.testnet, claimed_at: new Date().toISOString() })
    .where('id', '=', claimed.id)
    .execute()
  await db
    .updateTable('provider_identity')
    .set({ account_id: claimed.account_id })
    .where('id', '=', claimed.provider_identity_id)
    .execute()

  const result = await sendTip({ recipientProviderUserId })

  expect(result).toEqual(expect.objectContaining({ ok: true }))
  const next = await getClaimableAccount(recipientProviderUserId)
  expect(next).toEqual(
    expect.objectContaining({ chain_id: Tempo.chainLookup.localnet, claimed_at: null }),
  )
  expect(next.id).not.toBe(claimed.id)
  await expect(getBalance(claimed.account_address)).resolves.toBe(10_000n)
  await expect(getBalance(next.account_address)).resolves.toBe(10_000n)
}, 30_000) // 30 seconds

test('forwards no account to a wallet its member claimed on another chain', async () => {
  await connectSender()
  const recipientProviderUserId = `U${Nanoid.generate()}`
  await sendTip({ recipientProviderUserId })
  const claimable = await getClaimableAccount(recipientProviderUserId)
  // The member claimed an account on another chain, which they now connect as their wallet.
  const root = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
  const wallet = await factory.account.insert({ address: root.address })
  const { id: _, ...row } = await db
    .selectFrom('claimable_account')
    .selectAll()
    .where('id', '=', claimable.id)
    .executeTakeFirstOrThrow()
  await db
    .insertInto('claimable_account')
    .values({
      ...row,
      account_id: wallet.id,
      chain_id: Tempo.chainLookup.testnet,
      claimed_at: new Date().toISOString(),
      id: Nanoid.generate(),
    })
    .execute()
  await db
    .updateTable('claimable_account')
    .set({ tipped_at: new Date(Date.now() - Claim.tipGraceMs).toISOString() })
    .where('id', '=', claimable.id)
    .execute()
  const { link, token } = await createLink(claimable.member_id)
  executionCtx.waitUntil.mockClear()

  const response = await client.api.account.link[':token'].$post({
    json: {
      address: root.address,
      keyAuthorization: await AccountLink.signKeyAuthorization(root, {
        accessKeyAddress: link.access_key_address,
        chainId: Tempo.chainLookup.localnet,
        expiresAt: link.access_key_expires_at,
        tokenAddress: Tempo.addressLookup.pathUsd,
      }),
    },
    param: { token },
  })
  await Promise.all(executionCtx.waitUntil.mock.calls.map(([promise]) => promise))
  await sweepClaimableAccounts(env)

  expect(response.status).toBe(200)
  await expect(getConnectedAccountId(claimable.member_id)).resolves.toBe(wallet.id)
  await expect(getBalance(root.address)).resolves.toBe(0n)
  await expect(getBalance(claimable.account_address)).resolves.toBe(10_000n)
  await expect(
    db
      .selectFrom('claimable_account')
      .select(['sweep_started_at', 'swept_at'])
      .where('id', '=', claimable.id)
      .executeTakeFirstOrThrow(),
  ).resolves.toEqual({ sweep_started_at: null, swept_at: null })
}, 30_000) // 30 seconds

/**
 * Mocks Tempo ID's claim: a device code for the claim, a pending claim until the owner signs it,
 * and a submit that lands the claim's transaction on the local node.
 */
function mockTempoId(options: TempoIdOptions) {
  const claims: Claim[] = []
  const verificationUri = 'https://id.tempo.xyz/device?user_code=CLAIM-CODE'
  let pending: Awaited<ReturnType<typeof createPending>> | undefined
  let landed = false
  let polls = 0
  const land = async (signature: `0x${string}`) => {
    const receipt = await sendRawTransactionSync(tempo, {
      serializedTransaction: TxEnvelopeTempo.serialize(pending!.envelope, {
        signature: SignatureEnvelope.from({
          account: pending!.account,
          config: pending!.config,
          signatures: [SignatureEnvelope.from(Signature.fromHex(signature))],
        }),
      }),
    })
    if (receipt.status === 'success') landed = true
    return receipt
  }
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
    mswHttp.post(new URL('/oauth2/token', env.TEMPO_ID_URL).toString(), async () => {
      polls++
      await options.onPoll?.()
      if (options.slowDown) return HttpResponse.json({ error: 'slow_down' }, { status: 400 })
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
      const receipt = await land(body.signature)
      if (receipt.status !== 'success')
        return HttpResponse.json({ error: 'claim_failed' }, { status: 500 })
      return HttpResponse.json({
        access_key: null,
        account: pending.account,
        chain_id: Tempo.chainLookup.localnet,
        transaction_hash: receipt.transactionHash,
      })
    }),
  )
  return { claims, getPending: () => pending, land, polls: () => polls, verificationUri }
}

type TempoIdOptions = {
  error?: string
  onPoll?: () => Promise<void>
  owner: `0x${string}`
  slowDown?: boolean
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

/** Funds a claimable account, which pays its claim's fee from its tips. */
async function fundClaimableAccount(address: string) {
  await Actions.token.mintSync(tempo, {
    account: Account.fromSecp256k1(env.FEE_PAYER_PRIVATE_KEY_TESTNET),
    amount: parseUnits('10', 6),
    to: address as `0x${string}`,
    token: Tempo.addressLookup.pathUsd,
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

/** Ends a claimable account's pending-tip window, past the wait since its latest tip. */
async function expireClaimableAccount(id: string) {
  await db
    .updateTable('claimable_account')
    .set({
      expires_at: new Date(Date.now() - 1000).toISOString(), // 1 second ago
      tipped_at: new Date(Date.now() - Claim.tipGraceMs).toISOString(),
    })
    .where('id', '=', id)
    .execute()
}

async function getBalance(address: string, token: `0x${string}` = Tempo.addressLookup.pathUsd) {
  const balance = await Actions.token.getBalance(tempo, {
    account: address as `0x${string}`,
    token,
  })
  return balance.amount
}

/** Sends a claimable account 5,000 of a token that no tip pays in. */
async function sendAlphaUsd(address: string) {
  await Actions.token.mintSync(tempo, {
    account: Account.fromSecp256k1(env.FEE_PAYER_PRIVATE_KEY_TESTNET),
    amount: 5_000n,
    feeToken: Tempo.addressLookup.pathUsd,
    to: address as `0x${string}`,
    token: Tempo.addressLookup.alphaUsd,
  })
}

/** Returns the claimable account that a member's tips land in, the newest open one. */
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
    .where('claimable_account.swept_at', 'is', null)
    .orderBy('claimable_account.created_at', 'desc')
    .executeTakeFirstOrThrow()
}

async function getConnectedAccountId(memberId: string) {
  const identity = await db
    .selectFrom('member')
    .innerJoin('provider_identity', 'provider_identity.id', 'member.provider_identity_id')
    .select('provider_identity.account_id')
    .where('member.id', '=', memberId)
    .executeTakeFirstOrThrow()
  return identity.account_id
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
