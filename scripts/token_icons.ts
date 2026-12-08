// Downloads token icons (SVG) from the Tempo API token list and writes the 64px PNGs Slack shows
// to `public/tokens/<symbol>.png`. Covers every token in `Tempo.addressLookup`. Requires
// ImageMagick (`magick`) with SVG support.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Address } from 'ox'
import * as Tempo from '../src/lib/tempo.ts'

const outputDir = join(import.meta.dirname, '../public/tokens')
const tempDir = mkdtempSync(join(tmpdir(), 'token_icons_'))
const remaining = new Set(Object.values(Tempo.addressLookup))

try {
  for (const chainId of [Tempo.chainLookup.mainnet, Tempo.chainLookup.testnet]) {
    const response = await fetch(`https://api.tempo.xyz/v1/tokenlist?chainId=${chainId}`)
    if (!response.ok)
      throw new Error(`Token list for chain ${chainId} returned ${response.status}.`)
    const tokenList = (await response.json()) as {
      tokens: { address: `0x${string}`; logoURI?: string; symbol: string }[]
    }
    for (const token of tokenList.tokens) {
      const address = [...remaining].find((value) => Address.isEqual(value, token.address))
      if (!address || !token.logoURI) continue
      const icon = await fetch(token.logoURI)
      if (!icon.ok) throw new Error(`Icon for ${token.symbol} returned ${icon.status}.`)
      const svgPath = join(tempDir, `${address}.svg`)
      writeFileSync(svgPath, Buffer.from(await icon.arrayBuffer()))
      const file = `${token.symbol.toLowerCase().replace('.', '')}.png`
      execFileSync('magick', [
        '-background',
        'none',
        '-density',
        '600',
        svgPath,
        '-resize',
        '64x64',
        // pathUSD's logo is square; crop it to a circle to match the other icons
        ...(token.symbol === 'pathUSD'
          ? [
              '-alpha',
              'set',
              '(',
              '-size',
              '64x64',
              'xc:none',
              '-fill',
              'white',
              '-draw',
              'circle 31.5,31.5 31.5,0',
              ')',
              '-compose',
              'DstIn',
              '-composite',
            ]
          : []),
        // Drop timestamps so reruns produce identical files
        '-strip',
        join(outputDir, file),
      ])
      remaining.delete(address)
      console.log(`${token.symbol} -> public/tokens/${file}`)
    }
  }
  if (remaining.size) console.warn(`No icon found for ${[...remaining].join(', ')}`)
} finally {
  rmSync(tempDir, { force: true, recursive: true })
}
