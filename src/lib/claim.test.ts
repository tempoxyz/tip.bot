import { AbiFunction, Address, Hex, Secp256k1, Signature } from 'ox'
import { AccountConfig, KeyAuthorization } from 'ox/tempo'
import { afterEach, expect, test, vi } from 'vitest'
import * as AccessKey from '#/lib/accessKey.ts'
import * as Claim from '#/lib/claim.ts'
import * as Tempo from '#/lib/tempo.ts'
import type * as TempoId from '#/lib/tempoId.ts'
import * as ClaimTest from '#test/claim.ts'

const key = AccessKey.generate()
const config = Claim.createConfig(key.address)
const owner = Address.fromPublicKey(
  Secp256k1.getPublicKey({ privateKey: Secp256k1.randomPrivateKey() }),
)
// The permissions of a Tipbot connection, as `TempoId.permissions` returns them.
const permissions = {
  chainId: Tempo.chainLookup.localnet,
  expiry: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60, // 30 days
  limits: [{ limit: 100_000_000n, period: 30 * 24 * 60 * 60, token: Tempo.addressLookup.pathUsd }],
  scopes: ['transfer(address,uint256)', 'transferWithMemo(address,uint256,bytes32)'].map(
    (signature) => ({
      address: Tempo.addressLookup.pathUsd,
      selector: AbiFunction.getSelector(signature),
    }),
  ),
} satisfies ReturnType<typeof TempoId.permissions>
const calls = ClaimTest.getCalls({ config, keyAddress: key.address, owner, permissions })
const tempoIdEnv = {
  TEMPO_ID_CLIENT_ID: 'https://__PREVIEW_APEX__.tip.bot',
  TEMPO_ID_CLIENT_SECRET: 'secret',
  TEMPO_ID_URL: 'https://id.tempo.xyz',
} satisfies Pick<Env, 'TEMPO_ID_CLIENT_ID' | 'TEMPO_ID_CLIENT_SECRET' | 'TEMPO_ID_URL'>

afterEach(() => {
  vi.restoreAllMocks()
})

test('creates a claimable account owned by one key', () => {
  expect(config.owners).toEqual([{ owner: key.address, weight: 1 }])
  expect(config.threshold).toBe(1)
  expect(config.version).toBe(0n)
  expect(Claim.createConfig(key.address).salt).not.toBe(config.salt)
})

test('returns the claim of a claimable account', () => {
  const claim = Claim.getClaim(
    {
      chain_id: Tempo.chainLookup.localnet,
      config: JSON.stringify(AccountConfig.toRpc(config)),
      key_address: key.address,
    },
    permissions,
  )

  expect(claim).toEqual({
    access_key: {
      address: key.address,
      expiry: permissions.expiry,
      limits: [
        { limit: '100000000', period: 30 * 24 * 60 * 60, token: Tempo.addressLookup.pathUsd },
      ],
      scopes: permissions.scopes,
    },
    account: Address.checksum(AccountConfig.getAddress(config)),
    chain: Tempo.chainLookup.localnet,
    config: { owners: [{ owner: key.address, weight: 1 }], salt: config.salt, threshold: 1 },
  })
})

test('verifies a claim transaction and signs its digest', () => {
  const pending = ClaimTest.createPending({ calls, chainId: Tempo.chainLookup.localnet, config })

  const verified = Claim.verify({ config, keyAddress: key.address, pending, permissions })
  const signature = Claim.sign(key.privateKey, verified.digest)

  expect(verified).toEqual({ digest: pending.digest, owner: Address.checksum(owner) })
  expect(Hex.size(signature)).toBe(65)
  expect(
    Address.checksum(
      Secp256k1.recoverAddress({
        payload: verified.digest,
        signature: Signature.fromHex(signature),
      }),
    ),
  ).toBe(key.address)
})

test('refuses claim transactions that do more than the claim', () => {
  const otherKey = AccessKey.generate()
  const transfer = {
    data: '0xa9059cbb' as Hex.Hex,
    to: Tempo.addressLookup.pathUsd as Address.Address,
  }
  const cases = [
    {
      message: 'Claim transaction must authorize the key, then update the owners.',
      pending: ClaimTest.createPending({
        calls: [...calls, transfer],
        chainId: Tempo.chainLookup.localnet,
        config,
      }),
    },
    {
      message: 'Claim transaction authorizes another key.',
      pending: ClaimTest.createPending({
        calls: ClaimTest.getCalls({ config, keyAddress: otherKey.address, owner, permissions }),
        chainId: Tempo.chainLookup.localnet,
        config,
      }),
    },
    {
      message: 'Claim transaction key limits do not match Tipbot policy.',
      pending: ClaimTest.createPending({
        calls: ClaimTest.getCalls({
          config,
          keyAddress: key.address,
          owner,
          permissions: {
            ...permissions,
            limits: [{ ...permissions.limits[0]!, limit: 1_000_000_000_000n }],
          },
        }),
        chainId: Tempo.chainLookup.localnet,
        config,
      }),
    },
    {
      message: 'Claim transaction keeps the Tipbot key as owner.',
      pending: ClaimTest.createPending({
        calls: ClaimTest.getCalls({
          config,
          keyAddress: key.address,
          owner: key.address,
          permissions,
        }),
        chainId: Tempo.chainLookup.localnet,
        config,
      }),
    },
    {
      message: 'Claim transaction is for another chain.',
      pending: ClaimTest.createPending({ calls, chainId: Tempo.chainLookup.testnet, config }),
    },
    {
      message: 'Claim digest does not match its transaction.',
      pending: {
        ...ClaimTest.createPending({ calls, chainId: Tempo.chainLookup.localnet, config }),
        digest: Hex.random(32),
      },
    },
  ]

  for (const { message, pending } of cases)
    expect(() => Claim.verify({ config, keyAddress: key.address, pending, permissions })).toThrow(
      message,
    )
})

test("keeps Tempo ID's polling interval, or RFC 8628's 5 seconds without one", async () => {
  const claim = Claim.getClaim(
    {
      chain_id: Tempo.chainLookup.localnet,
      config: JSON.stringify(AccountConfig.toRpc(config)),
      key_address: key.address,
    },
    permissions,
  )
  const device = {
    device_code: 'device-code',
    expires_in: 600, // 10 minutes
    verification_uri_complete: 'https://id.tempo.xyz/device?user_code=CLAIM-CODE',
  }
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ ...device, interval: 7 }))
    .mockResolvedValueOnce(Response.json(device))

  const results = [
    await Claim.requestDeviceCode(tempoIdEnv, claim),
    await Claim.requestDeviceCode(tempoIdEnv, claim),
  ]

  expect(results.map((result) => result.interval)).toEqual([7, 5])
})

test('tells a slow_down poll from a pending one', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ error: 'authorization_pending' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ error: 'slow_down' }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ error: 'access_denied' }, { status: 400 }))

  const results = [
    await Claim.pollDeviceCode(tempoIdEnv, 'device-code'),
    await Claim.pollDeviceCode(tempoIdEnv, 'device-code'),
    await Claim.pollDeviceCode(tempoIdEnv, 'device-code'),
  ]

  expect(results).toEqual([
    { status: 'pending' },
    { status: 'slow_down' },
    { message: 'The claim was declined in Tempo ID.', status: 'failed' },
  ])
})

test('stores a key authorization with the permissions of the claimed key', () => {
  const account = AccountConfig.getAddress(config)
  const authorization = KeyAuthorization.fromRpc(
    Claim.getKeyAuthorization({ account, permissions, privateKey: key.privateKey }),
  )

  expect(Address.checksum(authorization.address)).toBe(key.address)
  expect(authorization.expiry).toBe(permissions.expiry)
  expect(authorization.limits).toEqual(permissions.limits)
  expect(authorization.scopes).toEqual(permissions.scopes)
})
