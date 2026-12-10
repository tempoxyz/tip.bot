import { AbiFunction, Address, Hex, Secp256k1, Signature } from 'ox'
import { AccountConfig, KeyAuthorization } from 'ox/tempo'
import { expect, test } from 'vitest'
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
  const signatures = Claim.sign(key.privateKey, verified.digests)

  expect(verified).toEqual({
    digests: { keyAuthorization: undefined, transaction: pending.digests.transaction },
    owner: Address.checksum(owner),
  })
  expect(Object.keys(signatures)).toEqual(['transaction'])
  expect(Hex.size(signatures.transaction)).toBe(65)
  expect(
    Address.checksum(
      Secp256k1.recoverAddress({
        payload: verified.digests.transaction,
        signature: Signature.fromHex(signatures.transaction),
      }),
    ),
  ).toBe(key.address)
})

test('signs the key authorization of a claim for its own key', () => {
  const account = AccountConfig.getAddress(config)
  const payload = KeyAuthorization.getSignPayload(
    KeyAuthorization.from({
      account,
      address: key.address,
      chainId: BigInt(permissions.chainId),
      expiry: permissions.expiry,
      limits: permissions.limits,
      scopes: permissions.scopes,
      type: 'secp256k1',
    } as never),
  )
  const wrapped = AccountConfig.getSignPayload({ account, config, payload })

  for (const keyAuthorization of [payload, wrapped]) {
    const pending = ClaimTest.createPending({
      calls,
      chainId: Tempo.chainLookup.localnet,
      config,
      keyAuthorization,
    })
    const verified = Claim.verify({ config, keyAddress: key.address, pending, permissions })
    const signatures = Claim.sign(key.privateKey, verified.digests)

    expect(
      Address.checksum(
        Secp256k1.recoverAddress({
          payload: keyAuthorization,
          signature: Signature.fromHex(signatures.key_authorization!),
        }),
      ),
    ).toBe(key.address)
  }
  expect(() =>
    Claim.verify({
      config,
      keyAddress: key.address,
      pending: ClaimTest.createPending({
        calls,
        chainId: Tempo.chainLookup.localnet,
        config,
        keyAuthorization: Hex.random(32),
      }),
      permissions,
    }),
  ).toThrow('Claim key authorization does not match Tipbot policy.')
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
        digests: { transaction: Hex.random(32) },
      },
    },
  ]

  for (const { message, pending } of cases)
    expect(() => Claim.verify({ config, keyAddress: key.address, pending, permissions })).toThrow(
      message,
    )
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
