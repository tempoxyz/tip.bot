import { expect, test } from 'vitest'
import * as Slack from '#/lib/slack.ts'
import * as Tempo from '#/lib/tempo.ts'

test('classifies invalid Slack destinations as non-retryable', () => {
  expect(
    Slack.classifySlackError(Slack.slackApiError('chat.postMessage', 'not_in_channel')),
  ).toMatchObject({
    code: 'not_in_channel',
    errorClass: 'invalid_destination',
    retryable: false,
  })
})

test('classifies Slack rate limits as retryable', () => {
  expect(Slack.classifySlackError({ response: { status: 429 } })).toMatchObject({
    errorClass: 'rate_limited',
    retryable: true,
    status: 429,
  })
})

test('classifies oversized Slack payloads as non-retryable payload errors', () => {
  expect(Slack.classifySlackError(new Error('Slack API error: msg_too_long'))).toMatchObject({
    errorClass: 'invalid_payload',
    retryable: false,
  })
})

test('normalizes Slack adapter channel ids', () => {
  expect(Slack.getChannelId('slack:C123:1700000000.000100')).toBe('C123')
  expect(Slack.getChannelId('D123')).toBe('D123')
  expect(Slack.isDMChannelId('slack:D123:1700000000.000100')).toBe(true)
  expect(Slack.isDMChannelId('slack:C123')).toBe(false)
})

test('normalizes Slack mention text by removing bot mentions', () => {
  expect(Slack.normalizeMentionText('<@U123>   tip <@U456>', 'U123')).toBe('tip <@U456>')
  expect(Slack.normalizeMentionText('<@U123|tipbot> hello <@U123>', 'U123')).toBe('hello')
})

test('parses Slack mention tip text only when recipient intent is clear', () => {
  expect(Slack.parseMentionTipText('tip <@U456> for coffee')).toBe('<@U456> for coffee')
  expect(Slack.parseMentionTipText('hello <@U456>')).toBe(null)
  expect(Slack.parseMentionTipText('send <!subteam^S123|@team> 1')).toBe('<!subteam^S123|@team> 1')
})

test('replaces token symbols after amounts with token icons', () => {
  expect(
    Slack.withTokenIcons(
      [
        {
          text: {
            text: '<@U1> sent <@U2> $0.001 OUSD for <https://x.test/OUSD|1 USDC.e> · <https://explore.tempo.xyz/tx/0x1|Receipt>\n• <@U3>',
            type: 'mrkdwn',
          },
          type: 'section',
        },
        {
          elements: [{ text: 'Ticket: $5 pathUSD · Tickets: 2', type: 'mrkdwn' }],
          type: 'context',
        },
        { text: { text: 'Pot: $10 · 3 OUSD holders', type: 'mrkdwn' }, type: 'section' },
      ],
      'tip.bot',
    ),
  ).toEqual([
    {
      elements: [
        { text: '<@U1> sent <@U2> $0.001', type: 'mrkdwn' },
        { alt_text: 'OUSD', image_url: 'https://tip.bot/tokens/ousd.png', type: 'image' },
        {
          text: 'for <https://x.test/OUSD|1 USDC.e> · <https://explore.tempo.xyz/tx/0x1|Receipt>',
          type: 'mrkdwn',
        },
      ],
      type: 'context',
    },
    { text: { text: '• <@U3>', type: 'mrkdwn' }, type: 'section' },
    {
      elements: [
        { text: 'Ticket: $5', type: 'mrkdwn' },
        { alt_text: 'pathUSD', image_url: 'https://tip.bot/tokens/pathusd.png', type: 'image' },
        { text: '· Tickets: 2', type: 'mrkdwn' },
      ],
      type: 'context',
    },
    { text: { text: 'Pot: $10 · 3 OUSD holders', type: 'mrkdwn' }, type: 'section' },
  ])
})

test('uses workspace token emoji and falls back to icons for the rest', () => {
  expect(
    Slack.withTokenIcons(
      [
        { text: { text: '<@U1> tipped <@U2> $1 OUSD', type: 'mrkdwn' }, type: 'section' },
        {
          text: { text: 'Pot: $2 OUSD\nTicket: $1 USDC.e · Tickets: 2', type: 'mrkdwn' },
          type: 'section',
        },
        { elements: [{ text: 'Paid $3 ousd', type: 'mrkdwn' }], type: 'context' },
      ],
      'tip.bot',
      new Set(['tipbot_ousd']),
    ),
  ).toEqual([
    { text: { text: '<@U1> tipped <@U2> $1 :tipbot_ousd:', type: 'mrkdwn' }, type: 'section' },
    { text: { text: 'Pot: $2 :tipbot_ousd:', type: 'mrkdwn' }, type: 'section' },
    {
      elements: [
        { text: 'Ticket: $1', type: 'mrkdwn' },
        { alt_text: 'USDC.e', image_url: 'https://tip.bot/tokens/usdce.png', type: 'image' },
        { text: '· Tickets: 2', type: 'mrkdwn' },
      ],
      type: 'context',
    },
    { elements: [{ text: 'Paid $3 :tipbot_ousd:', type: 'mrkdwn' }], type: 'context' },
  ])
})

test('names the default token only when the workspace has its emoji', () => {
  const emojiNames = new Set(['tipbot_ousd'])
  const amount = (symbol: string, isDefaultToken: boolean, names: ReadonlySet<string>) =>
    Slack.formatTokenAmount({ amount: '0.001', currency: 'USD', isDefaultToken, symbol }, names)

  expect(amount('OUSD', true, emojiNames)).toBe('$0.001 OUSD')
  expect(amount('OUSD', true, new Set())).toBe('$0.001')
  expect(amount('pathUSD', true, emojiNames)).toBe('$0.001')
  expect(amount('pathUSD', false, new Set())).toBe('$0.001 pathUSD')
  expect(Slack.withTokenEmoji(`${amount('OUSD', true, emojiNames)} each`, emojiNames)).toBe(
    '$0.001 :tipbot_ousd: each',
  )
  expect(Slack.withTokenEmoji(amount('pathUSD', false, emojiNames), emojiNames)).toBe(
    '$0.001 pathUSD',
  )
  expect(Slack.tokenEmoji('PathUSD', new Set(['tipbot_pathusd']))).toBe(':tipbot_pathusd:')
  expect(
    Slack.withTokenIcons(
      [
        {
          text: {
            text: `<@U1> sent <@U2> ${amount('OUSD', true, emojiNames)} for test`,
            type: 'mrkdwn',
          },
          type: 'section',
        },
      ],
      'tip.bot',
      emojiNames,
    ),
  ).toEqual([
    {
      text: { text: '<@U1> sent <@U2> $0.001 :tipbot_ousd: for test', type: 'mrkdwn' },
      type: 'section',
    },
  ])
})

test('formats reaction tip amounts in their currency emoji currency', () => {
  const workspace = { chain_id: Tempo.chainLookup.mainnet, default_token_address: null }
  expect(Slack.formatReactionTipAmount(workspace, { amount: 10_000, emoji: 'euro' })).toBe('€0.01')
  expect(Slack.formatReactionTipAmount(workspace, { amount: 10_000, emoji: 'pound' })).toBe('£0.01')
  expect(Slack.formatReactionTipAmount(workspace, { amount: 10_000, emoji: 'cad' })).toBe('CA$0.01')
  expect(Slack.formatReactionTipAmount(workspace, { amount: 10_000, emoji: 'brl' })).toBe('R$0.01')
  expect(Slack.formatReactionTipAmount(workspace, { amount: 1_000, emoji: 'pizza' })).toBe('$0.001')
})
