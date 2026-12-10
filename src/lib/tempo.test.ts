import { expect, test } from 'vitest'
import * as Tempo from '#/lib/tempo.ts'

test('returns supported Tempo chains', () => {
  expect(Tempo.getChain(Tempo.chainLookup.mainnet).id).toBe(Tempo.chainLookup.mainnet)
  expect(Tempo.getChain(Tempo.chainLookup.testnet).id).toBe(Tempo.chainLookup.testnet)
  expect(Tempo.getChain(Tempo.chainLookup.localnet).id).toBe(Tempo.chainLookup.localnet)
  expect(() => Tempo.getChain(1)).toThrow('Unsupported Tempo chain 1.')
})

test('returns optional RPC URLs by chain', () => {
  expect(
    Tempo.getRpcUrl({ RPC_URL_MAINNET: 'https://mainnet.example' }, Tempo.chainLookup.mainnet),
  ).toBe('https://mainnet.example')
  expect(Tempo.getRpcUrl({ RPC_CREDENTIALS: 'account:secret' }, Tempo.chainLookup.mainnet)).toBe(
    'https://account:secret@rpc.tempo.xyz',
  )
  expect(
    Tempo.getRpcUrl({ RPC_URL_TESTNET: 'https://testnet.example' }, Tempo.chainLookup.testnet),
  ).toBe('https://testnet.example')
  expect(
    Tempo.getRpcUrl({ RPC_URL_TESTNET: 'https://testnet.example' }, Tempo.chainLookup.localnet),
  ).toBe('https://testnet.example')
  expect(Tempo.getRpcUrl({}, Tempo.chainLookup.mainnet)).toBe('https://rpc.tempo.xyz')
  expect(Tempo.getRpcUrl({}, 1)).toBe(undefined)
})

test('returns default token by chain', () => {
  expect(Tempo.addressLookup.ousd).toBe('0x20c0000000000000000000006a37DA5C996874BE')
  expect(Tempo.getDefaultTokenAddress(Tempo.chainLookup.mainnet)).toBe(Tempo.addressLookup.ousd)
  expect(Tempo.getDefaultTokenAddress(Tempo.chainLookup.testnet)).toBe(Tempo.addressLookup.ousd)
  expect(Tempo.getDefaultTokenAddress(Tempo.chainLookup.localnet)).toBe(Tempo.addressLookup.pathUsd)
})

test('checks allowed tokens by chain', () => {
  expect(Tempo.isAllowedToken(Tempo.chainLookup.mainnet, Tempo.addressLookup.ousd)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.mainnet, Tempo.addressLookup.pathUsd)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.mainnet, Tempo.addressLookup.usdcE)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.mainnet, Tempo.addressLookup.usdt0)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.mainnet, Tempo.addressLookup.alphaUsd)).toBe(false)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.mainnet, Tempo.addressLookup.eurcE)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.mainnet, Tempo.addressLookup.gbpa)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.testnet, Tempo.addressLookup.eurcE)).toBe(false)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.mainnet, Tempo.addressLookup.tmxn)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.testnet, Tempo.addressLookup.ousd)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.localnet, Tempo.addressLookup.ousd)).toBe(false)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.testnet, Tempo.addressLookup.pathUsd)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.testnet, Tempo.addressLookup.alphaUsd)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.testnet, Tempo.addressLookup.betaUsd)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.testnet, Tempo.addressLookup.thetaUsd)).toBe(true)
  expect(Tempo.isAllowedToken(Tempo.chainLookup.localnet, Tempo.addressLookup.pathUsd)).toBe(true)
  expect(Tempo.isAllowedToken(1, Tempo.addressLookup.pathUsd)).toBe(false)
})

test('resolves supported token aliases', () => {
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'OUSD')).toBe(Tempo.addressLookup.ousd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'OpenUSD')).toBe(Tempo.addressLookup.ousd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.testnet, 'ousd')).toBe(Tempo.addressLookup.ousd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.localnet, 'ousd')).toBe(null)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'usd')).toBe(Tempo.addressLookup.ousd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.testnet, 'usd')).toBe(Tempo.addressLookup.ousd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.localnet, 'usd')).toBe(Tempo.addressLookup.pathUsd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'usd', Tempo.addressLookup.pathUsd)).toBe(
    Tempo.addressLookup.pathUsd,
  )
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'usd', Tempo.addressLookup.usdcE)).toBe(
    Tempo.addressLookup.usdcE,
  )
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'pathUSD')).toBe(
    Tempo.addressLookup.pathUsd,
  )
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'USDC.e')).toBe(Tempo.addressLookup.usdcE)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'usdc')).toBe(Tempo.addressLookup.usdcE)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'USDT')).toBe(Tempo.addressLookup.usdt0)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.testnet, 'beta')).toBe(Tempo.addressLookup.betaUsd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'beta')).toBe(null)
})

test('resolves banknote emoji to their currency tokens', () => {
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':euro:')).toBe(Tempo.addressLookup.eurcE)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':POUND:')).toBe(Tempo.addressLookup.gbpa)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':brl:')).toBe(Tempo.addressLookup.brla)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':cad:')).toBe(Tempo.addressLookup.cadd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':chf:')).toBe(Tempo.addressLookup.chfau)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':mxn:')).toBe(Tempo.addressLookup.tmxn)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':sek:')).toBe(Tempo.addressLookup.sekau)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'sek')).toBe(Tempo.addressLookup.sekau)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.testnet, ':cad:')).toBe(null)
  // `:cadd:` is an unrelated custom emoji in Tempo's Slack, not the Canadian dollar banknote.
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':cadd:')).toBe(null)
  // The dollar banknote tips the workspace's dollar token, and OUSD when the default is not one.
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':dollar:')).toBe(
    Tempo.addressLookup.ousd,
  )
  expect(
    Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':dollar:', Tempo.addressLookup.usdcE),
  ).toBe(Tempo.addressLookup.usdcE)
  expect(
    Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':dollar:', Tempo.addressLookup.eurcE),
  ).toBe(Tempo.addressLookup.ousd)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, 'eur')).toBe(Tempo.addressLookup.eurcE)
  expect(Tempo.getTokenAddress(Tempo.chainLookup.testnet, ':euro:')).toBe(null)
  // The retired custom banknotes keep their currency for saved settings and old messages.
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':tipbot_eur:')).toBe(
    Tempo.addressLookup.eurcE,
  )
  expect(Tempo.getTokenAddress(Tempo.chainLookup.mainnet, ':pizza:')).toBe(null)
  expect(Tempo.getCurrencyEmojiTokenAddress(Tempo.chainLookup.mainnet, 'moneybag')).toBe(null)
})

test('formats Tempo token symbols and transaction links', () => {
  expect(Tempo.getTokenMetadataFallback(Tempo.addressLookup.ousd)).toEqual({
    currency: 'USD',
    symbol: 'OUSD',
  })
  expect(Tempo.getTokenMetadataFallback(Tempo.addressLookup.pathUsd)).toEqual({
    currency: 'USD',
    symbol: 'PathUSD',
  })
  expect(Tempo.getTokenMetadataFallback(Tempo.addressLookup.alphaUsd)).toEqual({
    currency: 'USD',
    symbol: 'AlphaUSD',
  })
  expect(Tempo.getTokenMetadataFallback(Tempo.addressLookup.betaUsd)).toEqual({
    currency: 'USD',
    symbol: 'BetaUSD',
  })
  expect(Tempo.getTokenMetadataFallback(Tempo.addressLookup.thetaUsd)).toEqual({
    currency: 'USD',
    symbol: 'ThetaUSD',
  })
  expect(Tempo.getTokenMetadataFallback(Tempo.addressLookup.usdcE)).toEqual({
    currency: 'USD',
    symbol: 'USDC.e',
  })
  expect(Tempo.getTokenMetadataFallback(Tempo.addressLookup.usdt0)).toEqual({
    currency: 'USD',
    symbol: 'USDT0',
  })
  expect(Tempo.getTokenMetadataFallback('0x0000000000000000000000000000000000000002')).toEqual({
    currency: 'USD',
    symbol: '0x0000…0002',
  })
  expect(Tempo.explorerLink(Tempo.chainLookup.testnet, Tempo.addressLookup.pathUsd)).toContain(
    `/address/${Tempo.addressLookup.pathUsd}`,
  )
  expect(Tempo.formatTxLink(Tempo.chainLookup.testnet, '0xabc')).toContain('/receipt/0xabc')
})
