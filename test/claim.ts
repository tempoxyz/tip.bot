import { Address, Hex } from 'ox'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData } from 'viem'
import { Abis, Actions, Addresses } from 'viem/tempo'
import type * as TempoId from '#/lib/tempoId.ts'

type Call = { data: Hex.Hex; to: Address.Address }

/**
 * Returns the calls of a claim's transaction, as Tempo ID prepares them: authorize the owner's key
 * with Tipbot's permissions, then hand the account to its new owner.
 */
export function getCalls(input: {
  config: AccountConfig.Config
  keyAddress: Address.Address
  owner: Address.Address
  permissions: ReturnType<typeof TempoId.permissions>
}): Call[] {
  return [
    {
      data: encodeFunctionData({
        abi: Abis.accountKeychain,
        args: [
          input.keyAddress,
          0,
          {
            allowAnyCalls: false,
            allowedCalls: [...new Set(input.permissions.scopes.map((scope) => scope.address))].map(
              (target) => ({
                selectorRules: input.permissions.scopes
                  .filter((scope) => scope.address === target)
                  .map((scope) => ({ recipients: [], selector: scope.selector as Hex.Hex })),
                target: target as Address.Address,
              }),
            ),
            enforceLimits: true,
            expiry: BigInt(input.permissions.expiry),
            limits: input.permissions.limits.map((limit) => ({
              amount: limit.limit,
              period: BigInt(limit.period),
              token: limit.token as Address.Address,
            })),
          },
        ],
        functionName: 'authorizeKey',
      }),
      to: Addresses.accountKeychain,
    },
    Actions.accounts.updateConfig.call({
      currentConfig: input.config,
      nextConfig: { owners: [{ owner: input.owner, weight: 1 }], threshold: 1 },
    }) as Call,
  ]
}

/** Returns a pending claim: the unsigned transaction of `calls`, and the digests its owner signs. */
export function createPending(input: {
  calls: readonly Call[]
  chainId: number
  config: AccountConfig.Config
  gas?: bigint | undefined
  keyAuthorization?: `0x${string}` | undefined
  maxFeePerGas?: bigint | undefined
  nonce?: bigint | undefined
}) {
  const envelope = TxEnvelopeTempo.from({
    calls: input.calls,
    chainId: input.chainId,
    feeToken: Addresses.pathUsd,
    gas: input.gas ?? 5_000_000n,
    maxFeePerGas: input.maxFeePerGas ?? 100_000_000_000n,
    maxPriorityFeePerGas: 0n,
    nonce: input.nonce ?? 0n,
    nonceKey: 0n,
  })
  return {
    digests: {
      ...(input.keyAuthorization ? { key_authorization: input.keyAuthorization } : {}),
      transaction: AccountConfig.getSignPayload({
        account: AccountConfig.getAddress(input.config),
        config: input.config,
        payload: TxEnvelopeTempo.getSignPayload(envelope),
      }),
    },
    envelope,
    expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(), // 5 minutes
    id: crypto.randomUUID(),
    transaction: TxEnvelopeTempo.serialize(envelope),
  }
}
