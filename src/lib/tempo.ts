import { Address } from 'ox'
import { tempo, tempoLocalnet, tempoModerato } from 'viem/tempo/chains'

export const addressLookup = {
  alphaUsd: Address.checksum('0x20c0000000000000000000000000000000000001'),
  betaUsd: Address.checksum('0x20c0000000000000000000000000000000000002'),
  brla: Address.checksum('0x20c000000000000000000000f047dd7018e50367'),
  cadd: Address.checksum('0x20c000000000000000000000d65b4808c85dbb81'),
  chfau: Address.checksum('0x20c00000000000000000000042109aef2f8b28e1'),
  eurcE: Address.checksum('0x20c0000000000000000000001621e21f71cf12fb'),
  gbpa: Address.checksum('0x20c0000000000000000000000a6da882d075a4c3'),
  ousd: Address.checksum('0x20c0000000000000000000006a37DA5C996874BE'),
  pathUsd: Address.checksum('0x20c0000000000000000000000000000000000000'),
  sekau: Address.checksum('0x20c0000000000000000000002e2829d90e7da7fa'),
  thetaUsd: Address.checksum('0x20c0000000000000000000000000000000000003'),
  tmxn: Address.checksum('0x20c00000000000000000000034f24d8ba7d094fc'),
  usdcE: Address.checksum('0x20C000000000000000000000b9537d11c60E8b50'),
  usdt0: Address.checksum('0x20c00000000000000000000014f22ca97301eb73'),
} as const

/** US dollar tokens, which Tempo takes fees in, OUSD first as the default. */
export const usdTokenAddresses = [
  addressLookup.ousd,
  addressLookup.pathUsd,
  addressLookup.usdcE,
  addressLookup.usdt0,
  addressLookup.alphaUsd,
  addressLookup.betaUsd,
  addressLookup.thetaUsd,
]

/** Mainnet coins for other currencies, one per currency, which their banknote emoji tip in. */
export const nonUsdTokenAddresses = [
  addressLookup.brla,
  addressLookup.cadd,
  addressLookup.chfau,
  addressLookup.eurcE,
  addressLookup.gbpa,
  addressLookup.sekau,
  addressLookup.tmxn,
]

export const chainLookup = {
  localnet: tempoLocalnet.id,
  mainnet: tempo.id,
  testnet: tempoModerato.id,
} as const

export function getChain(chainId: number) {
  if (chainId === chainLookup.mainnet) return tempo
  if (chainId === chainLookup.testnet) return tempoModerato
  if (chainId === chainLookup.localnet) return tempoLocalnet
  throw new Error(`Unsupported Tempo chain ${chainId}.`)
}

export function getDefaultTokenAddress(chainId: number) {
  if (chainId === chainLookup.mainnet || chainId === chainLookup.testnet) return addressLookup.ousd
  return addressLookup.pathUsd
}

export function getRpcUrl(
  env: Pick<Env, 'RPC_CREDENTIALS' | 'RPC_URL_MAINNET' | 'RPC_URL_TESTNET'>,
  chainId: number,
) {
  if (chainId === chainLookup.mainnet) {
    const auth = env.RPC_CREDENTIALS
    return env.RPC_URL_MAINNET || `https://${auth ? `${auth}@` : ''}rpc.tempo.xyz`
  }
  if (chainId === chainLookup.testnet || chainId === chainLookup.localnet)
    return env.RPC_URL_TESTNET || undefined
  return undefined
}

export function getFeePayerPrivateKey(
  env: Pick<Env, 'FEE_PAYER_PRIVATE_KEY_MAINNET' | 'FEE_PAYER_PRIVATE_KEY_TESTNET'>,
  chainId: number,
) {
  if (chainId === chainLookup.mainnet) return env.FEE_PAYER_PRIVATE_KEY_MAINNET
  if (chainId === chainLookup.testnet || chainId === chainLookup.localnet)
    return env.FEE_PAYER_PRIVATE_KEY_TESTNET
  return undefined
}

export function getChainName(chainId: number) {
  return getChain(chainId).name
}

export function formatTxLink(chainId: number, transactionHash: string) {
  const chain = getChain(chainId)
  return `${chain.blockExplorers?.default.url ?? chain.rpcUrls.default.http[0]}/receipt/${transactionHash}`
}

export function explorerLink(chainId: number, address: string) {
  const chain = getChain(chainId)
  return `${chain.blockExplorers?.default.url ?? chain.rpcUrls.default.http[0]}/address/${address}`
}

/** Returns the tokens that Tipbot tips in on a chain, its default token among them. */
export function getAllowedTokenAddresses(chainId: number): readonly Address.Address[] {
  if (chainId === chainLookup.mainnet)
    return [
      ...nonUsdTokenAddresses,
      addressLookup.ousd,
      addressLookup.pathUsd,
      addressLookup.usdcE,
      addressLookup.usdt0,
    ]
  if (chainId === chainLookup.testnet)
    return [
      addressLookup.ousd,
      addressLookup.pathUsd,
      addressLookup.alphaUsd,
      addressLookup.betaUsd,
      addressLookup.thetaUsd,
    ]
  if (chainId === chainLookup.localnet)
    return [
      addressLookup.pathUsd,
      addressLookup.alphaUsd,
      addressLookup.betaUsd,
      addressLookup.thetaUsd,
    ]
  return []
}

export function isAllowedToken(chainId: number, tokenAddress: string) {
  const token = Address.checksum(tokenAddress)
  return getAllowedTokenAddresses(chainId).some((allowed) => Address.isEqual(token, allowed))
}

export function getTokenAddress(
  chainId: number,
  value: string,
  defaultTokenAddress?: string | null,
) {
  const address = Address.validate(value) ? Address.checksum(value) : null
  if (address && isAllowedToken(chainId, address)) return address

  // Banknote emoji, such as `:euro:`, pick their currency's token.
  const emoji = value.match(/^:([a-z0-9_+-]+):(?::skin-tone-[2-6]:)?$/i)?.[1]?.toLowerCase()
  if (emoji) return getCurrencyEmojiTokenAddress(chainId, emoji, defaultTokenAddress)

  const normalized = value.toLowerCase().replace(/[.\-_\s]/g, '')
  const tokenAddress = (() => {
    if (normalized === 'brla' || normalized === 'brl') return addressLookup.brla
    if (normalized === 'cadd' || normalized === 'cad') return addressLookup.cadd
    if (normalized === 'chfau' || normalized === 'chf') return addressLookup.chfau
    if (normalized === 'eurc' || normalized === 'eurce' || normalized === 'eur')
      return addressLookup.eurcE
    if (normalized === 'gbpa' || normalized === 'gbp') return addressLookup.gbpa
    if (normalized === 'ousd' || normalized === 'openusd') return addressLookup.ousd
    if (normalized === 'pathusd' || normalized === 'path') return addressLookup.pathUsd
    if (normalized === 'sekau' || normalized === 'sek') return addressLookup.sekau
    if (normalized === 'tmxn' || normalized === 'mxn') return addressLookup.tmxn
    if (normalized === 'usd')
      return defaultTokenAddress
        ? Address.checksum(defaultTokenAddress)
        : getDefaultTokenAddress(chainId)
    if (normalized === 'usdce' || normalized === 'usdc') return addressLookup.usdcE
    if (normalized === 'usdt0' || normalized === 'usdt') return addressLookup.usdt0
    if (normalized === 'alphausd' || normalized === 'alpha') return addressLookup.alphaUsd
    if (normalized === 'betausd' || normalized === 'beta') return addressLookup.betaUsd
    if (normalized === 'thetausd' || normalized === 'theta') return addressLookup.thetaUsd
    return null
  })()
  if (tokenAddress && isAllowedToken(chainId, tokenAddress)) return tokenAddress
  return null
}

/**
 * Returns the fee allowance an access key for a non-dollar token, such as EURC.e, also carries.
 * Tempo takes fees only in dollar tokens and counts a self-paid fee against the key's limits, so
 * without it the key cannot pay its own fee when sponsorship fails.
 */
export function getAccessKeyFeeLimit(chainId: number, tokenAddress: string, period: number) {
  if (getTokenMetadataFallback(tokenAddress).currency === 'USD') return undefined
  return { limit: 100_000n, period, token: getDefaultTokenAddress(chainId) } // $0.10
}

/**
 * Returns the token a banknote emoji (`:dollar:`, `:euro:`, `:pound:`, or the custom `:cad:`, `:chf:`,
 * `:sek:`, `:brl:` and `:mxn:`) tips in on a chain. Reactions with the custom ones tip only when the
 * workspace saved an amount for them.
 * Dollars tip in the workspace's default token when it is a dollar token, and otherwise in the
 * chain default, OUSD on mainnet and testnet. The retired `:tipbot_usd:`, `:tipbot_eur:` and
 * `:tipbot_gbp:` still count, so saved reaction amounts and old messages keep their currency.
 * Returns null for other emoji, and for currencies with no allowed token on the chain, such as
 * euros on testnet.
 */
export function getCurrencyEmojiTokenAddress(
  chainId: number,
  emoji: string,
  defaultTokenAddress?: string | null,
) {
  const tokenAddress = (() => {
    if (['dollar', 'tipbot_usd'].includes(emoji))
      return defaultTokenAddress && getTokenMetadataFallback(defaultTokenAddress).currency === 'USD'
        ? Address.checksum(defaultTokenAddress)
        : getDefaultTokenAddress(chainId)
    if (['euro', 'tipbot_eur'].includes(emoji)) return addressLookup.eurcE
    if (['pound', 'tipbot_gbp'].includes(emoji)) return addressLookup.gbpa
    if (emoji === 'brl') return addressLookup.brla
    if (emoji === 'cad') return addressLookup.cadd
    if (emoji === 'chf') return addressLookup.chfau
    if (emoji === 'mxn') return addressLookup.tmxn
    if (emoji === 'sek') return addressLookup.sekau
    return null
  })()
  if (tokenAddress && isAllowedToken(chainId, tokenAddress)) return tokenAddress
  return null
}

export function getTokenMetadataFallback(tokenAddress: string) {
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.brla))
    return { currency: 'BRL', symbol: 'BRLA' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.cadd))
    return { currency: 'CAD', symbol: 'CADD' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.chfau))
    return { currency: 'CHF', symbol: 'CHFAU' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.eurcE))
    return { currency: 'EUR', symbol: 'EURC.e' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.gbpa))
    return { currency: 'GBP', symbol: 'GBPA' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.ousd))
    return { currency: 'USD', symbol: 'OUSD' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.pathUsd))
    return { currency: 'USD', symbol: 'PathUSD' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.sekau))
    return { currency: 'SEK', symbol: 'SEKAU' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.tmxn))
    return { currency: 'MXN', symbol: 'tMXN' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.alphaUsd))
    return { currency: 'USD', symbol: 'AlphaUSD' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.betaUsd))
    return { currency: 'USD', symbol: 'BetaUSD' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.thetaUsd))
    return { currency: 'USD', symbol: 'ThetaUSD' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.usdcE))
    return { currency: 'USD', symbol: 'USDC.e' }
  if (Address.isEqual(Address.checksum(tokenAddress), addressLookup.usdt0))
    return { currency: 'USD', symbol: 'USDT0' }
  return { currency: 'USD', symbol: `${tokenAddress.slice(0, 6)}…${tokenAddress.slice(-4)}` }
}
