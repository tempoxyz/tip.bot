import { type Context, Hono } from 'hono'
import { Address, Base64, Hex, PublicKey, Secp256k1 } from 'ox'
import * as chat from 'chat'
import { z } from 'zod'
import * as Chat from '#/chat.ts'
import * as AccessKey from '#/lib/accessKey.ts'
import * as AccountLink from '#/lib/accountLink.ts'
import { getPreviewReactionTipEmojis, getSlackBotDisplayName, getSlackCommand } from '#/lib/app.ts'
import * as Claim from '#/lib/claim.ts'
import { formatAmount } from '#/lib/format.ts'
import * as hono from '#/lib/hono.ts'
import * as Nanoid from '#/lib/nanoid.ts'
import * as Slack from '#/lib/slack.ts'
import * as Tempo from '#/lib/tempo.ts'
import * as TempoId from '#/lib/tempoId.ts'
import * as Timing from '#/lib/timing.ts'
import * as Tip from '#/lib/tip.ts'
import * as Twitter from '#/lib/twitter.ts'
import { processSlackReactionMessage } from '#/queues/slackReaction.ts'
import * as DB from '#db/client.ts'

type AppEnv = {
  Bindings: Env
  Variables: {
    db: DB.Type
  }
}

export const api = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.set('db', DB.create(c.env.DB))
    await next()
  })
  // The web app manifest that the root page links. Tempo ID reads its redirect URIs for an app whose
  // client ID is its origin, such as a preview.
  .get('/api/auth/manifest.webmanifest', (c) =>
    c.json(
      { name: 'Tipbot', redirect_uris: [new URL('/api/auth/callback', c.req.url).toString()] },
      200,
      { 'content-type': 'application/manifest+json' },
    ),
  )
  .get('/api/auth/start', async (c) =>
    c.redirect(await TempoId.start(c, { intent: { kind: 'dash' } }), 302),
  )
  .get('/api/auth/callback', async (c) => {
    const result = await TempoId.complete(c).catch((error) => {
      console.error('Tempo ID callback failed:', error)
      return undefined
    })
    if (!result) return c.redirect('/', 302)
    const intent = result.intent
    if (intent.kind === 'dash') return c.redirect('/dash', 302)

    const key = await TempoId.adopt(c.env, result.session)
    if (intent.kind === 'link') {
      // The link verifies the key authorization against the access key that its row names.
      await c.var.db
        .updateTable('account_link_token')
        .set({
          access_key_address: key.address,
          access_key_ciphertext: key.ciphertext,
          access_key_public_key: key.publicKey,
        })
        .where('token_hash', '=', await AccountLink.hashToken(c.env, intent.token))
        .where('used_at', 'is', null)
        .execute()
      const response = await linkAccount(c, {
        address: key.rootAddress,
        keyAuthorization: key.keyAuthorization,
        token: intent.token,
      })
      return c.redirect(await getResultUrl(`/connect/${intent.token}`, response), 302)
    }
    if (intent.kind === 'confirm') {
      const response = await confirmPayment(c, {
        accessKey: { address: key.address, privateKey: key.privateKey },
        address: key.rootAddress,
        keyAuthorization: key.keyAuthorization,
        token: intent.token,
      })
      // The receipt link names the payment's chain, which the result page cannot read.
      const chainId = await Tip.getConfirmationData(c.env, intent.token)
        .then((data) => data.payload.chainId)
        .catch(() => undefined)
      const resultUrl = await getResultUrl(`/confirm/${intent.token}`, response)
      return c.redirect(chainId ? `${resultUrl}&chain=${chainId}` : resultUrl, 302)
    }

    // An X link verifies the key authorization against the access key that its challenge names.
    await c.var.db
      .updateTable('provider_link_challenge')
      .set({
        access_key_address: key.address,
        access_key_ciphertext: key.ciphertext,
        access_key_public_key: key.publicKey,
      })
      .where('id', '=', intent.challengeId)
      .where('used_at', 'is', null)
      .execute()
    const redirectUrl = new URL('/link/x', c.req.url)
    try {
      if (intent.kind === 'x_oauth') {
        const oauth = await Twitter.createOAuthAuthorizationUrl(c.env, {
          address: key.rootAddress,
          challengeId: intent.challengeId,
          keyAuthorization: key.keyAuthorization,
          redirectUri: new URL('/api/link/twitter/oauth/callback', c.req.url).toString(),
        })
        return c.redirect(oauth.authorizationUrl, 302)
      }
      const proof = await Twitter.createProof(c.env, {
        address: key.rootAddress,
        challengeId: intent.challengeId,
        keyAuthorization: key.keyAuthorization,
      })
      redirectUrl.searchParams.set('challenge', intent.challengeId)
      redirectUrl.searchParams.set('proof', proof.proof)
      return c.redirect(redirectUrl.toString(), 302)
    } catch (error) {
      console.error('Twitter link after Tempo ID failed:', error)
      redirectUrl.searchParams.set(
        'error',
        intent.kind === 'x_oauth' ? 'oauth_failed' : 'link_failed',
      )
      return c.redirect(redirectUrl.toString(), 302)
    }
  })
  .post('/api/auth/logout', async (c) => {
    await TempoId.end(c)
    return c.redirect('/', 303)
  })
  .get('/api/account/link/:token/start', async (c) => {
    const link = await c.var.db
      .selectFrom('account_link_token')
      .innerJoin('member', 'member.id', 'account_link_token.member_id')
      .innerJoin('workspace', 'workspace.id', 'member.workspace_id')
      .select([
        'account_link_token.access_key_expires_at',
        'account_link_token.claim_expires_at',
        'account_link_token.claimable_account_id',
        'account_link_token.expires_at',
        'account_link_token.id',
        'account_link_token.used_at',
        'member.provider_identity_id',
        'workspace.chain_id',
        'workspace.default_token_address',
      ])
      .where(
        'account_link_token.token_hash',
        '=',
        await AccountLink.hashToken(c.env, c.req.param('token')),
      )
      .executeTakeFirst()
    if (!link || link.used_at || Date.now() > new Date(link.expires_at).getTime())
      return c.redirect(`/connect/${c.req.param('token')}`, 302)

    // A member with tips in a claimable account on the link's chain claims it, unless they chose to
    // connect without it.
    const claimable =
      c.req.query('claim') !== 'skip' && link.provider_identity_id
        ? await getUnclaimedAccount(c.var.db, {
            chainId: link.chain_id,
            providerIdentityId: link.provider_identity_id,
          })
        : undefined
    if (claimable) {
      const url = new URL(`/connect/${c.req.param('token')}`, c.req.url)
      url.searchParams.set('status', 'claim')
      if (
        link.claimable_account_id === claimable.id &&
        link.claim_expires_at &&
        Date.now() < new Date(link.claim_expires_at).getTime()
      )
        return c.redirect(url.toString(), 302)
      try {
        // A claim that landed onchain without its link, such as one whose poll failed after Tempo
        // ID broadcast it, connects now: a new claim of the account could never land.
        const claimed = await Claim.isClaimed(c.env, {
          chainId: claimable.chain_id,
          config: Claim.getConfig(claimable),
          keyAddress: claimable.key_address,
        })
        if (claimed)
          return c.redirect(
            await getResultUrl(
              `/connect/${c.req.param('token')}`,
              await finishClaim(c, {
                claimable,
                expiresAt: claimed.expiresAt,
                link,
                token: c.req.param('token'),
              }),
            ),
            302,
          )
        const device = await Claim.requestDeviceCode(
          c.env,
          Claim.getClaim(claimable, getLinkPermissions(link, claimable.chain_id)),
        )
        await c.var.db
          .updateTable('account_link_token')
          .set({
            claim_device_code_ciphertext: await AccessKey.encrypt(
              c.env,
              Hex.fromString(device.deviceCode),
            ),
            claim_expires_at: device.expiresAt,
            claim_interval: device.interval,
            claim_polled_at: null,
            claim_verification_uri: device.verificationUri,
            claimable_account_id: claimable.id,
          })
          .where('id', '=', link.id)
          .execute()
      } catch (error) {
        console.error('Claim start failed:', error)
        url.searchParams.set(
          'error',
          error instanceof Error ? error.message : 'Tempo ID could not start the claim.',
        )
      }
      return c.redirect(url.toString(), 302)
    }

    const url = await TempoId.start(c, {
      accessKey: TempoId.permissions({
        chainId: link.chain_id,
        expiresAt: link.access_key_expires_at,
        limit: BigInt(AccountLink.reusableAccessKeyLimit),
        periodSeconds: AccountLink.reusableAccessKeyPeriodSeconds,
        tokenAddress: link.default_token_address ?? Tempo.getDefaultTokenAddress(link.chain_id),
      }),
      funding: TempoId.funding(
        link.chain_id,
        link.default_token_address ?? Tempo.getDefaultTokenAddress(link.chain_id),
      ),
      intent: { kind: 'link', token: c.req.param('token') },
    })
    return c.redirect(url, 302)
  })
  .post('/api/account/link/:token/resolve', async (c) => {
    // Connects again with the session's access key, and moves the wallet off the other account.
    const session = await TempoId.get(c)
    if (!session?.accessKey)
      return c.redirect(`/api/account/link/${c.req.param('token')}/start`, 303)
    const key = await TempoId.adopt(c.env, session)
    const response = await linkAccount(c, {
      address: key.rootAddress,
      disconnectExistingAccount: true,
      keyAuthorization: key.keyAuthorization,
      token: c.req.param('token'),
    })
    return c.redirect(await getResultUrl(`/connect/${c.req.param('token')}`, response), 303)
  })
  .post('/api/account/link/:token/claim', async (c) => {
    // The connect page polls this until the member approves the claim in Tempo ID. Tipbot signs
    // the claim's transaction as the account's owner, then connects the claimed account.
    const link = await c.var.db
      .selectFrom('account_link_token')
      .innerJoin('member', 'member.id', 'account_link_token.member_id')
      .innerJoin('workspace', 'workspace.id', 'member.workspace_id')
      .select([
        'account_link_token.access_key_expires_at',
        'account_link_token.claim_device_code_ciphertext',
        'account_link_token.claim_interval',
        'account_link_token.claimable_account_id',
        'account_link_token.expires_at',
        'account_link_token.id',
        'account_link_token.used_at',
        'member.provider_identity_id',
        'workspace.chain_id',
        'workspace.default_token_address',
      ])
      .where(
        'account_link_token.token_hash',
        '=',
        await AccountLink.hashToken(c.env, c.req.param('token')),
      )
      .executeTakeFirst()
    if (!link || link.used_at || Date.now() > new Date(link.expires_at).getTime())
      return c.json(
        {
          code: 'invalid_account_link' as const,
          message: 'This connection link is invalid or expired.',
          ok: false as const,
        },
        404,
      )
    const claimable =
      link.claimable_account_id && link.provider_identity_id
        ? await c.var.db
            .selectFrom('claimable_account')
            .innerJoin('account', 'account.id', 'claimable_account.account_id')
            .selectAll('claimable_account')
            .select('account.address as account_address')
            .where('claimable_account.id', '=', link.claimable_account_id)
            .where('claimable_account.provider_identity_id', '=', link.provider_identity_id)
            // A sweep marks an account claimed once its claim lands onchain, which may come before
            // this link connects it.
            .where('claimable_account.swept_at', 'is', null)
            .executeTakeFirst()
        : undefined
    if (!claimable)
      return c.json({ message: 'This link has no claim to finish.', ok: false as const }, 409)

    const config = Claim.getConfig(claimable)
    // RFC 8628 §3.2: a client polls every 5 seconds without an `interval`.
    const interval = link.claim_interval ?? 5 // 5 seconds
    const pending = (seconds: number) =>
      c.json({ interval: seconds, ok: true as const, status: 'pending' as const })
    // A claim that landed onchain connects, whatever happened to its device code: its owner swap
    // cannot be undone, so a new claim of the account could never land.
    const recover = async () => {
      const claimed = await Claim.isClaimed(c.env, {
        chainId: claimable.chain_id,
        config,
        keyAddress: claimable.key_address,
      })
      if (!claimed) return undefined
      return await finishClaim(c, {
        claimable,
        expiresAt: claimed.expiresAt,
        link,
        token: c.req.param('token'),
      })
    }
    // When this request reserved the account for its claim.
    let reservedAt: string | undefined
    const failed = async (message: string) => {
      const recovered = await recover().catch((error) => {
        console.error('Claim check failed:', error)
        return null
      })
      // Without the onchain check the claim may have landed, so the device code stays and the page
      // keeps polling until the check answers.
      if (recovered === null) return pending(interval)
      if (recovered) return recovered
      // The claim didn't land, so its reservation no longer holds the account from a sweep.
      if (reservedAt)
        await c.var.db
          .updateTable('claimable_account')
          .set({ claim_started_at: null, updated_at: new Date().toISOString() })
          .where('id', '=', claimable.id)
          .where('claim_started_at', '=', reservedAt)
          .execute()
      // A new claim starts from a new device code.
      await c.var.db
        .updateTable('account_link_token')
        .set({
          claim_device_code_ciphertext: null,
          claim_expires_at: null,
          claim_interval: null,
          claim_polled_at: null,
          claim_verification_uri: null,
        })
        .where('id', '=', link.id)
        .execute()
      return c.json({ message, ok: false as const }, 400)
    }
    if (!link.claim_device_code_ciphertext)
      return (
        (await recover().catch((error) => {
          console.error('Claim check failed:', error)
          return pending(interval)
        })) ?? c.json({ message: 'This link has no claim to finish.', ok: false as const }, 409)
      )

    try {
      // RFC 8628 §3.5: polls of Tempo ID wait `interval` seconds since the last, across every tab of
      // the page, so only the request that takes the slot polls.
      const now = new Date()
      const slot = await c.var.db
        .updateTable('account_link_token')
        .set({ claim_polled_at: now.toISOString() })
        .where('id', '=', link.id)
        .where((eb) =>
          eb.or([
            eb('claim_polled_at', 'is', null),
            eb('claim_polled_at', '<=', new Date(now.getTime() - interval * 1000).toISOString()),
          ]),
        )
        .executeTakeFirst()
      if (!slot.numUpdatedRows) return pending(interval)
      const poll = await Claim.pollDeviceCode(
        c.env,
        Hex.toString(await AccessKey.decrypt(c.env, link.claim_device_code_ciphertext)),
      )
      if (poll.status === 'pending') return pending(interval)
      if (poll.status === 'slow_down') {
        // RFC 8628 §3.5: each `slow_down` adds 5 seconds to the interval for the rest of the claim.
        await c.var.db
          .updateTable('account_link_token')
          .set({ claim_interval: interval + 5 }) // 5 seconds
          .where('id', '=', link.id)
          .execute()
        return pending(interval + 5)
      }
      if (poll.status === 'failed') return await failed(poll.message)
      if (poll.status === 'claim') {
        // A sweep that started may still send the account's balance away, so the account is no
        // longer the member's to claim. The claim reserves the account before Tipbot's key signs it
        // over, in one update, so no sweep leases it in between.
        const at = new Date().toISOString()
        const reserved = await c.var.db
          .updateTable('claimable_account')
          .set({ claim_started_at: at, updated_at: at })
          .where('id', '=', claimable.id)
          .where('claimed_at', 'is', null)
          .where('sweep_started_at', 'is', null)
          .where('swept_at', 'is', null)
          .executeTakeFirst()
        if (!reserved.numUpdatedRows)
          return await failed('This account is closing, so it can no longer be claimed.')
        reservedAt = at
        const verified = Claim.verify({
          config,
          keyAddress: claimable.key_address,
          pending: poll.claim,
          permissions: getLinkPermissions(link, claimable.chain_id),
        })
        const submitted = await Claim.submit(c.env, {
          id: poll.claim.id,
          signature: Claim.sign(
            await AccessKey.decrypt(c.env, claimable.key_ciphertext),
            verified.digest,
          ),
        })
        // Tempo ID prepares a new claim on the next poll.
        if (submitted.status === 'expired') return pending(interval)
      }
      const claimed = await Claim.isClaimed(c.env, {
        chainId: claimable.chain_id,
        config,
        keyAddress: claimable.key_address,
      })
      if (!claimed) return pending(interval)
      return await finishClaim(c, {
        claimable,
        expiresAt: claimed.expiresAt,
        link,
        token: c.req.param('token'),
      })
    } catch (error) {
      console.error('Claim failed:', error)
      return await failed(error instanceof Error ? error.message : 'The claim failed.')
    }
  })
  .get('/api/confirm/:token/start', async (c) => {
    // An expired or invalid link shows the page's expired state.
    const data = await Tip.getConfirmationData(c.env, c.req.param('token')).catch(() => undefined)
    if (!data) return c.redirect(`/confirm/${c.req.param('token')}`, 302)
    try {
      const payload = data.payload
      const accessKey = await (async () => {
        if (payload.kind === 'reusable_access_key')
          return TempoId.permissions({
            chainId: payload.chainId,
            expiresAt: payload.accessKeyExpiresAt ?? payload.expiresAt,
            limit: BigInt(payload.accessKeyLimit ?? AccountLink.reusableAccessKeyLimit),
            periodSeconds: AccountLink.reusableAccessKeyPeriodSeconds,
            tokenAddress: payload.tokenAddress,
          })
        // A one-time payment authorizes an access key for this payment alone: its total, to its
        // recipients, until the link expires.
        const recipients = await Tip.getConfirmationRecipientAddresses(c.env, c.req.param('token'))
        return TempoId.permissions({
          chainId: payload.chainId,
          expiresAt: payload.expiresAt,
          limit: BigInt(payload.amount) * BigInt(recipients.length),
          periodSeconds: AccountLink.confirmationLinkTtlMs / 1000, // 10 minutes
          recipients,
          tokenAddress: payload.tokenAddress,
        })
      })()
      const url = await TempoId.start(c, {
        accessKey,
        funding: TempoId.funding(data.payload.chainId, data.payload.tokenAddress),
        intent: { kind: 'confirm', token: c.req.param('token') },
      })
      return c.redirect(url, 302)
    } catch (error) {
      const url = new URL(`/confirm/${c.req.param('token')}`, c.req.url)
      url.searchParams.set(
        'error',
        error instanceof Error ? error.message : 'This payment link is invalid or expired.',
      )
      return c.redirect(url.toString(), 302)
    }
  })
  .get('/api/link/twitter/oauth/begin', async (c) => {
    try {
      const challenge = await Twitter.createOAuthLinkChallenge(c.env, {})
      return c.redirect(
        await TempoId.start(c, {
          accessKey: getTwitterPermissions(challenge),
          intent: { challengeId: challenge.challengeId, kind: 'x_oauth' },
        }),
        302,
      )
    } catch (error) {
      console.error('Twitter OAuth start failed:', error)
      return c.redirect('/link/x?error=oauth_failed', 302)
    }
  })
  .get(
    '/api/link/twitter/proof/begin',
    hono.validator(
      'query',
      z.object({
        username: z
          .string()
          .min(1)
          .max(16)
          .regex(/^@?[A-Za-z0-9_]{1,15}$/),
      }),
    ),
    async (c) => {
      try {
        const challenge = await Twitter.createLinkChallenge(c.env, {
          username: c.req.valid('query').username,
        })
        return c.redirect(
          await TempoId.start(c, {
            accessKey: getTwitterPermissions(challenge),
            intent: { challengeId: challenge.challengeId, kind: 'x_proof' },
          }),
          302,
        )
      } catch (error) {
        console.error('Twitter proof start failed:', error)
        return c.redirect('/link/x?error=link_failed', 302)
      }
    },
  )
  .get('/api/account/link/:token', async (c) => {
    const link = await c.var.db
      .selectFrom('account_link_token')
      .innerJoin('member', 'member.id', 'account_link_token.member_id')
      .innerJoin('workspace', 'workspace.id', 'member.workspace_id')
      .select([
        'account_link_token.access_key_address',
        'account_link_token.access_key_ciphertext',
        'account_link_token.access_key_expires_at',
        'account_link_token.access_key_public_key',
        'account_link_token.claim_expires_at',
        'account_link_token.claim_verification_uri',
        'account_link_token.expires_at',
        'account_link_token.id',
        'account_link_token.member_id',
        'account_link_token.used_at',
        'workspace.chain_id',
        'workspace.default_token_address',
        'workspace.id as workspace_id',
      ])
      .where(
        'account_link_token.token_hash',
        '=',
        await AccountLink.hashToken(c.env, c.req.param('token')),
      )
      .executeTakeFirst()
    if (!link || link.used_at || Date.now() > new Date(link.expires_at).getTime())
      return c.json(
        {
          code: 'invalid_account_link' as const,
          message: 'This connection link is invalid or expired.',
          ok: false as const,
        },
        404,
      )

    return c.json({
      accessKeyAddress: link.access_key_address,
      accessKeyExpiry: link.access_key_expires_at,
      accessKeyLimit: AccountLink.reusableAccessKeyLimitText,
      accessKeyLimitPeriodSeconds: AccountLink.reusableAccessKeyPeriodSeconds,
      accessKeyPublicKey: link.access_key_public_key as `0x${string}`,
      chainId: link.chain_id,
      chainName: Tempo.getChainName(link.chain_id),
      claimUrl:
        link.claim_expires_at && Date.now() < new Date(link.claim_expires_at).getTime()
          ? link.claim_verification_uri
          : null,
      expiresAt: link.expires_at,
      ok: true as const,
      tokenAddress: Address.checksum(
        link.default_token_address ?? Tempo.getDefaultTokenAddress(link.chain_id),
      ),
    })
  })
  .post(
    '/api/account/link/:token',
    hono.validator(
      'json',
      z.object({
        address: z.string().min(1),
        disconnectExistingAccount: z.boolean().optional(),
        keyAuthorization: z.unknown(),
      }),
    ),
    async (c) => await linkAccount(c, { ...c.req.valid('json'), token: c.req.param('token') }),
  )
  .post(
    '/api/link/twitter/challenge',
    hono.validator(
      'json',
      z.object({
        address: z.string().min(1).optional(),
        username: z
          .string()
          .min(1)
          .max(16)
          .regex(/^@?[A-Za-z0-9_]{1,15}$/),
      }),
    ),
    async (c) => {
      try {
        return c.json({
          ...(await Twitter.createLinkChallenge(c.env, c.req.valid('json'))),
          ok: true as const,
        })
      } catch (error) {
        return c.json(
          {
            code: 'twitter_link_challenge_failed' as const,
            message: error instanceof Error ? error.message : 'Could not start Twitter connection.',
            ok: false as const,
          },
          400,
        )
      }
    },
  )
  .post(
    '/api/link/twitter/proof',
    hono.validator(
      'json',
      z.object({
        address: z.string().min(1),
        challengeId: z.string().min(1),
        keyAuthorization: z.unknown(),
        username: z
          .string()
          .min(1)
          .max(16)
          .regex(/^@?[A-Za-z0-9_]{1,15}$/)
          .optional(),
      }),
    ),
    async (c) => {
      try {
        return c.json({
          ...(await Twitter.createProof(c.env, c.req.valid('json'))),
          ok: true as const,
        })
      } catch (error) {
        return c.json(
          {
            code: 'twitter_link_proof_failed' as const,
            message: error instanceof Error ? error.message : 'Could not prepare Twitter proof.',
            ok: false as const,
          },
          400,
        )
      }
    },
  )

  .post(
    '/api/link/twitter/oauth/challenge',
    hono.validator(
      'json',
      z.object({
        address: z.string().min(1).optional(),
      }),
    ),
    async (c) => {
      try {
        return c.json({
          ...(await Twitter.createOAuthLinkChallenge(c.env, c.req.valid('json'))),
          ok: true as const,
        })
      } catch (error) {
        return c.json(
          {
            code: 'twitter_oauth_challenge_failed' as const,
            message: error instanceof Error ? error.message : 'Could not start Twitter OAuth.',
            ok: false as const,
          },
          400,
        )
      }
    },
  )
  .post(
    '/api/link/twitter/oauth/start',
    hono.validator(
      'json',
      z.object({
        address: z.string().min(1),
        challengeId: z.string().min(1),
        keyAuthorization: z.unknown(),
      }),
    ),
    async (c) => {
      try {
        return c.json({
          ...(await Twitter.createOAuthAuthorizationUrl(c.env, {
            ...c.req.valid('json'),
            redirectUri: new URL('/api/link/twitter/oauth/callback', c.req.url).toString(),
          })),
          ok: true as const,
        })
      } catch (error) {
        return c.json(
          {
            code: 'twitter_oauth_start_failed' as const,
            message: error instanceof Error ? error.message : 'Could not start Twitter OAuth.',
            ok: false as const,
          },
          400,
        )
      }
    },
  )
  .get(
    '/api/link/twitter/oauth/callback',
    hono.validator(
      'query',
      z.union([
        z.object({ error: z.string().min(1) }).catchall(z.unknown()),
        z.object({ code: z.string().min(1), state: z.string().min(1) }).catchall(z.unknown()),
      ]),
    ),
    async (c) => {
      const redirectUrl = new URL('/link/x', c.req.url)
      try {
        const query = c.req.valid('query')
        if ('error' in query) throw new Error(`Twitter OAuth failed: ${String(query.error)}`)
        await Twitter.completeOAuthLinkChallenge(c.env, {
          code: query.code,
          redirectUri: new URL('/api/link/twitter/oauth/callback', c.req.url).toString(),
          state: query.state,
        })
        redirectUrl.searchParams.set('status', 'connected')
        return c.redirect(redirectUrl.toString())
      } catch (error) {
        console.error('Twitter OAuth callback failed:', error)
        redirectUrl.searchParams.set('error', 'oauth_failed')
        return c.redirect(redirectUrl.toString())
      }
    },
  )
  .post(
    '/api/link/twitter/verify',
    hono.validator(
      'json',
      z.object({
        challengeId: z.string().min(1),
        proof: z.string().min(1),
        tweetUrl: z.string().min(1).optional(),
      }),
    ),
    async (c) => {
      try {
        const result = await Twitter.verifyLinkChallenge(c.env, c.req.valid('json'))
        return c.json(result)
      } catch (error) {
        return c.json(
          {
            code: 'twitter_link_verify_failed' as const,
            message: error instanceof Error ? error.message : 'Could not verify Twitter proof.',
            ok: false as const,
          },
          400,
        )
      }
    },
  )
  .get('/api/confirm/:token', async (c) => {
    try {
      const data = await Tip.getConfirmationData(c.env, c.req.param('token'))
      const metadata = Tempo.getTokenMetadataFallback(data.payload.tokenAddress)
      const recipientInputs = data.payload.recipients ?? [
        {
          recipientProviderLabel: data.payload.recipientProviderLabel,
          recipientProviderUserId: data.payload.recipientProviderUserId,
          recipientProviderWorkspaceId: data.payload.recipientProviderWorkspaceId,
        },
      ]
      const recipientProfiles = await (async () => {
        // Resolve labels and avatars for confirmation recipients.
        const profiles = new Map<string, { avatarUrl?: string; label?: string }>()
        for (const recipient of recipientInputs) {
          const label = recipient.recipientProviderLabel?.trim()
          if (label) profiles.set(recipient.recipientProviderUserId, { label })
        }

        const missingProviderUserIds = Array.from(
          new Set(
            recipientInputs
              .map((recipient) => recipient.recipientProviderUserId)
              .filter((providerUserId) => !profiles.get(providerUserId)?.label),
          ),
        )
        if (missingProviderUserIds.length) {
          const members = await c.var.db
            .selectFrom('member')
            .select(['login', 'name', 'provider_user_id'])
            .where('workspace_id', '=', data.payload.workspaceId)
            .where('provider_user_id', 'in', missingProviderUserIds)
            .execute()
          for (const member of members) {
            const label = member.name?.trim() || member.login?.trim()
            if (label) profiles.set(member.provider_user_id, { label })
          }
        }

        if (data.payload.providerId === Twitter.twitterProviderId) {
          for (const recipient of recipientInputs) {
            const label = profiles.get(recipient.recipientProviderUserId)?.label
            if (!label) continue
            const profile = await Twitter.getUserByUsername(c.env, label).catch(() => null)
            const avatarUrl = profile?.profile_image_url?.trim()
            if (avatarUrl)
              profiles.set(recipient.recipientProviderUserId, {
                avatarUrl,
                label,
              })
          }
          return profiles
        }

        await Chat.getChat().initialize()
        for (const recipient of recipientInputs) {
          const installation = await Chat.getSlack().getInstallation(
            recipient.recipientProviderWorkspaceId ?? data.payload.providerId,
          )
          if (!installation) continue
          const user = await Slack.getUserInfo({
            apiUrl: c.env.SLACK_API_URL,
            botToken: installation.botToken,
            providerUserId: recipient.recipientProviderUserId,
            withBotToken: (botToken, fn) => Chat.getSlack().withBotToken(botToken, fn),
          }).catch(() => undefined)
          const label =
            user?.profile?.display_name?.trim() ||
            user?.profile?.real_name?.trim() ||
            user?.real_name?.trim() ||
            user?.name?.trim()
          const avatarUrl =
            user?.profile?.image_72?.trim() ||
            user?.profile?.image_192?.trim() ||
            user?.profile?.image_48?.trim()
          if (label || avatarUrl)
            profiles.set(recipient.recipientProviderUserId, {
              avatarUrl,
              label: profiles.get(recipient.recipientProviderUserId)?.label ?? label,
            })
        }
        return profiles
      })()
      const recipients = recipientInputs.map((recipient) => ({
        recipientAvatarUrl: recipientProfiles.get(recipient.recipientProviderUserId)?.avatarUrl,
        recipientProviderLabel:
          recipient.recipientProviderLabel ??
          recipientProfiles.get(recipient.recipientProviderUserId)?.label,
        recipientProviderUserId: recipient.recipientProviderUserId,
        recipientProviderWorkspaceId: recipient.recipientProviderWorkspaceId,
      }))
      const recipientProfile = recipientProfiles.get(data.payload.recipientProviderUserId)
      const recipientAvatarUrl = recipientProfile?.avatarUrl
      const recipientProviderLabel = data.payload.recipientProviderLabel ?? recipientProfile?.label
      return c.json({
        accessKeyAddress: data.accessKey.address,
        accessKeyExpiry:
          data.payload.kind === 'reusable_access_key'
            ? (data.payload.accessKeyExpiresAt ?? data.payload.expiresAt)
            : data.payload.expiresAt,
        accessKeyLimit:
          data.payload.kind === 'reusable_access_key'
            ? formatAmount(
                Number(data.payload.accessKeyLimit ?? AccountLink.reusableAccessKeyLimit),
              )
            : formatAmount(data.payload.amount),
        accessKeyLimitPeriodSeconds:
          data.payload.kind === 'reusable_access_key'
            ? AccountLink.reusableAccessKeyPeriodSeconds
            : AccountLink.confirmationLinkTtlMs / 1000,
        accessKeyPublicKey: data.accessKey.publicKey as `0x${string}`,
        amount: formatAmount(data.payload.amount),
        chainId: data.payload.chainId,
        groupId: data.payload.groupId,
        groupLabel: data.payload.groupLabel,
        kind: data.payload.kind,
        memo: data.payload.memo,
        ok: true as const,
        providerLabel: data.payload.providerId === Twitter.twitterProviderId ? 'X' : 'Slack',
        recipientAvatarUrl,
        recipientProviderLabel,
        recipientProviderUserId: data.payload.recipientProviderUserId,
        recipients,
        skippedRecipients: data.payload.skippedRecipients ?? [],
        tokenAddress: Address.checksum(data.payload.tokenAddress),
        tokenCurrency: metadata.currency,
        tokenSymbol: metadata.symbol,
      })
    } catch (error) {
      return c.json(
        {
          code: 'invalid_confirmation' as const,
          message: error instanceof Error ? error.message : 'Confirmation link expired',
          ok: false as const,
        },
        404,
      )
    }
  })
  .post(
    '/api/confirm/:token',
    hono.validator(
      'json',
      z.object({
        address: z.string().min(1),
        keyAuthorization: z.unknown(),
      }),
    ),
    async (c) => await confirmPayment(c, { ...c.req.valid('json'), token: c.req.param('token') }),
  )
  .get('/api/chat/twitter', async (c) => {
    const crcToken = c.req.query('crc_token')
    if (!crcToken) return c.json({ ok: false as const }, 400)
    return await Twitter.handleCrcChallenge(c.env, crcToken)
  })
  .post('/api/chat/twitter', async (c) => {
    try {
      const body = await c.req.text()
      if (
        !(await Twitter.verifyWebhookSignature(c.env, {
          body,
          signature: c.req.header('x-twitter-webhooks-signature'),
        }))
      )
        return c.json({ code: 'invalid_signature' as const, ok: false as const }, 401)
      await Twitter.handleWebhook(c.env, JSON.parse(body))
      return c.json({ ok: true as const })
    } catch (error) {
      console.error('Twitter webhook failed:', error)
      return c.json(
        {
          code: 'twitter_webhook_failed' as const,
          message: error instanceof Error ? error.message : 'Twitter webhook failed.',
          ok: false as const,
        },
        400,
      )
    }
  })
  .post('/api/chat/slack', async (c) => {
    const receivedAt = Date.now()
    const request = c.req.raw
    const body = await request.text()
    if (
      !(await Slack.verifySlackSignature({
        body,
        signature: request.headers.get('x-slack-signature'),
        signingSecret: c.env.SLACK_SIGNING_SECRET,
        timestamp: request.headers.get('x-slack-request-timestamp'),
      }))
    )
      return new Response('Invalid signature', { status: 401 })

    const reaction = (() => {
      let payload: unknown
      try {
        payload = JSON.parse(body)
      } catch {
        return null
      }
      const parsed = z
        .object({
          authorizations: Slack.reactionEventSchema.shape.authorizations,
          event: Slack.reactionEventSchema.omit({
            authorizations: true,
            event_id: true,
            team_id: true,
          }),
          event_id: z.string().min(1),
          team_id: z.string().min(1),
          type: z.literal('event_callback'),
        })
        .safeParse(payload)
      if (!parsed.success) return null
      return Slack.reactionEventSchema.parse({
        ...parsed.data.event,
        authorizations: parsed.data.authorizations,
        event_id: parsed.data.event_id,
        team_id: parsed.data.team_id,
      })
    })()
    if (reaction) {
      if (reaction.type === 'reaction_removed') return new Response('', { status: 200 })
      // Slack retries an event it thinks went unanswered; enqueue each event_id once.
      await Chat.getChat().initialize()
      const duplicateKey = `slack:webhook:${reaction.event_id}`
      const inserted = await Chat.getChat()
        .getState()
        .setIfNotExists(duplicateKey, true, 65 * 60 * 1000) // 65 minutes
      if (!inserted) return new Response('', { status: 200 })
      try {
        // A durable backup: the queue delivers it a minute later, and it does nothing once the
        // run below finishes. Waiting on the queue added 1 to 7 s to every reaction tip.
        await c.env.SLACK_REACTION_QUEUE.send(reaction, { delaySeconds: 60 }) // 1 minute
      } catch (error) {
        console.error('Failed to enqueue signed Slack reaction event:', error)
        await Chat.getChat().getState().delete(duplicateKey)
        return new Response('Queue unavailable', { status: 503 })
      }
      const timing = Timing.create('event', receivedAt)
      c.executionCtx.waitUntil(
        Timing.run(timing, async () => {
          Timing.mark('handler_ms')
          // Time from Slack's reaction event until this webhook received it.
          Timing.set(
            'received_after_event_ms',
            receivedAt - Math.round(Number(reaction.event_ts) * 1000),
          )
          // Not the last attempt, so a failure throws and the queued copy retries it.
          await Chat.processSlackReaction(reaction)
          await Chat.getChat()
            .getState()
            .set(processSlackReactionMessage.doneKey(reaction), true, 65 * 60 * 1000) // 65 minutes
        })
          .catch((error) =>
            console.warn('Slack reaction failed; its queued copy retries it.', error),
          )
          .finally(() => Timing.log(timing)),
      )
      return new Response('', { status: 200 })
    }

    const params = request.headers
      .get('content-type')
      ?.includes('application/x-www-form-urlencoded')
      ? new URLSearchParams(body)
      : null
    const duplicateKey = (() => {
      // Dedupe Slack block action retries before they can repeat side effects like
      // opening modals, deleting messages, or posting admin-denied notices.
      const interaction = (() => {
        const raw = params?.get('payload')
        if (!raw) return null
        let payload: unknown
        try {
          payload = JSON.parse(raw)
        } catch {
          return null
        }
        const parsed = z
          .looseObject({
            actions: z
              .array(
                z.object({
                  action_id: z.string().min(1).optional(),
                  value: z.string().optional(),
                }),
              )
              .optional(),
            container: z
              .looseObject({
                message_ts: z.string().optional(),
                view_id: z.string().optional(),
              })
              .optional(),
            team: z.object({ id: z.string().min(1) }).optional(),
            trigger_id: z.string().min(1).optional(),
            type: z.string().min(1),
            user: z.object({ id: z.string().min(1) }).optional(),
          })
          .safeParse(payload)
        if (!parsed.success) return null
        if (parsed.data.type !== 'block_actions') return null
        const actions = parsed.data.actions
          ?.map((action) => `${action.action_id ?? ''}:${action.value ?? ''}`)
          .join(',')
        return [
          'slack:interaction',
          parsed.data.team?.id ?? '',
          parsed.data.user?.id ?? '',
          parsed.data.trigger_id ?? '',
          parsed.data.container?.message_ts ?? parsed.data.container?.view_id ?? '',
          actions ?? '',
        ].join(':')
      })()
      return interaction
    })()
    if (duplicateKey) {
      await Chat.getChat().initialize()
      const inserted = await Chat.getChat()
        .getState()
        .setIfNotExists(duplicateKey, true, 65 * 60 * 1000) // 65 minutes
      if (!inserted) return params ? new Response('', { status: 200 }) : c.json({ ok: true })
    }

    // Republish the Home tab when a user opens it. We intercept here because the
    // chat-adapter/slack AppHomeOpenedEvent does not expose team_id, so we can't
    // reliably resolve the workspace from inside bot.onAppHomeOpened.
    if (!params) {
      const payload = (() => {
        try {
          return JSON.parse(body)
        } catch {
          return null
        }
      })()
      const homeOpened = (() => {
        const parsed = z.safeParse(
          z.object({
            event: z
              .object({
                channel: z.string().min(1).optional(),
                tab: z.string().optional(),
                type: z.string().min(1),
                user: z.string().min(1),
              })
              .optional(),
            team_id: z.string().min(1).optional(),
            type: z.string().min(1).optional(),
          }),
          payload,
        )
        if (!parsed.success) return null
        if (parsed.data.type !== 'event_callback') return null
        if (parsed.data.event?.type !== 'app_home_opened') return null
        if (parsed.data.event.tab && parsed.data.event.tab !== 'home') return null
        if (!parsed.data.team_id) return null
        return { slackUserId: parsed.data.event.user, teamId: parsed.data.team_id }
      })()
      if (homeOpened) {
        c.executionCtx.waitUntil(
          Slack.publishHome({
            env: c.env,
            getInstallation: (teamId) => Chat.getSlack().getInstallation(teamId),
            getTokenEmojiNames: Chat.getTokenEmojiNames,
            initializeChat: () => Chat.getChat().initialize(),
            publishHomeView: (slackUserId, view) =>
              Chat.getSlack().publishHomeView(slackUserId, view),
            slackUserId: homeOpened.slackUserId,
            teamId: homeOpened.teamId,
            withBotToken: (botToken, fn) => Chat.getSlack().withBotToken(botToken, fn),
          }).catch((error) => {
            console.error('publishHome failed', error)
          }),
        )
        return new Response('', { status: 200 })
      }
    }

    if (params?.has('command') && !params.has('payload')) {
      const botMissingFromChannel = await (async () => {
        // Slash-command HTTP responses can render even when bot API posting cannot.
        // Detect that case before handing off to async chat handling.
        const channelId = params.get('channel_id')
        const teamId = params.get('team_id')
        if (!channelId || !teamId) return false
        if (channelId.startsWith('D')) return false

        await Chat.getChat().initialize()
        const installation = await Chat.getSlack().getInstallation(teamId)
        if (!installation) return false

        const conversation = await Slack.getConversationInfo({
          apiUrl: c.env.SLACK_API_URL,
          botToken: installation.botToken,
          channelId,
          withBotToken: (botToken, fn) => Chat.getSlack().withBotToken(botToken, fn),
        })
        if (!conversation.isShared && !conversation.isOrgShared && conversation.isMember === false)
          return true
        // The tip handler reuses this lookup instead of calling conversations.info again.
        const triggerId = params.get('trigger_id')
        if (triggerId) Chat.slashCommandConversations.set(triggerId, conversation)
        return false
      })()
      if (botMissingFromChannel)
        return c.json({
          response_type: 'ephemeral' as const,
          text: (() => {
            // Echo the attempted command so the member can retry after inviting Tipbot.
            const commandText = [
              params.get('command') || getSlackCommand(c.env.HOST),
              params.get('text'),
            ]
              .filter(Boolean)
              .join(' ')
            return [
              'Tipbot isn’t in this channel, so it can’t send tips here yet.',
              '',
              `Run \`/invite @${getSlackBotDisplayName(c.env.HOST)}\`, then try this again:`,
              `\`${commandText}\``,
            ].join('\n')
          })(),
        })

      const tasks: Promise<unknown>[] = []
      const timing = Timing.create('slash', receivedAt)
      const task = Timing.run(timing, async () => {
        // The handler starts as the 200 below acknowledges Slack.
        Timing.mark('ack_ms')
        await Chat.getChat().webhooks.slack(
          new Request(request.url, {
            body,
            headers: request.headers,
            method: request.method,
          }),
          {
            waitUntil(promise) {
              tasks.push(promise)
              try {
                c.executionCtx.waitUntil(promise)
              } catch {}
            },
          },
        )
        await Promise.all(tasks)
      }).finally(() => {
        Timing.log(timing)
        const triggerId = params.get('trigger_id')
        if (triggerId) Chat.slashCommandConversations.delete(triggerId)
      })
      c.executionCtx.waitUntil(task)
      return new Response('', { status: 200 })
    }

    const tasks: Promise<unknown>[] = []
    const timing = Timing.create('event', receivedAt)
    const response = await Timing.run(timing, () =>
      Chat.getChat().webhooks.slack(
        new Request(request.url, {
          body,
          headers: request.headers,
          method: request.method,
        }),
        {
          waitUntil(promise) {
            tasks.push(promise)
            try {
              c.executionCtx.waitUntil(promise)
            } catch {}
          },
        },
      ),
    )
    // Mentions and button clicks send tips in the background, so log once that work settles.
    try {
      c.executionCtx.waitUntil(Promise.allSettled(tasks).then(() => Timing.log(timing)))
    } catch {}
    return response
  })
  .get('/api/chat/slack/install', async (c) => {
    const redirectUri = `https://${c.env.HOST}/api/chat/slack/oauth/callback`
    const payload = Base64.fromString(
      JSON.stringify({ expiresAt: Date.now() + 10 * 60 * 1000, redirectUri }), // 10 minutes
      { pad: false, url: true },
    )

    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(c.env.SECRET_KEY),
      { hash: 'SHA-256', name: 'HMAC' },
      false,
      ['sign'],
    )
    const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
    const url = new URL('/oauth/v2/authorize', c.env.SLACK_API_URL)
    url.searchParams.set('client_id', c.env.SLACK_CLIENT_ID)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set(
      'scope',
      [
        'app_mentions:read',
        'assistant:write',
        'channels:history',
        'channels:read',
        'chat:write',
        'commands',
        'emoji:read',
        'groups:history',
        'groups:read',
        'reactions:read',
        'usergroups:read',
        'users:read',
      ].join(','),
    )
    url.searchParams.set('state', `${payload}.${Hex.fromBytes(new Uint8Array(digest))}`)
    return Response.redirect(url.toString(), 302)
  })
  .get(
    '/api/chat/slack/oauth/callback',
    hono.validator(
      'query',
      z.union([
        z.object({ error: z.string().min(1) }).catchall(z.unknown()),
        z.object({ code: z.string().min(1), state: z.string().min(1) }).catchall(z.unknown()),
      ]),
    ),
    async (c) => {
      try {
        const query = c.req.valid('query')
        if ('error' in query)
          return c.json(
            {
              code: 'slack_install_failed' as const,
              message: `Slack install failed: ${String(query.error)}`,
            },
            400,
          )

        const [payload, signature] = query.state.split('.')
        if (!payload || !signature)
          return c.json(
            {
              code: 'invalid_slack_install_state' as const,
              message: 'Slack install state is invalid.',
            },
            400,
          )

        const key = await crypto.subtle.importKey(
          'raw',
          new TextEncoder().encode(c.env.SECRET_KEY),
          { hash: 'SHA-256', name: 'HMAC' },
          false,
          ['sign'],
        )
        const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
        const expectedSignature = Hex.fromBytes(new Uint8Array(digest))
        if (signature.length !== expectedSignature.length)
          return c.json(
            {
              code: 'invalid_slack_install_state' as const,
              message: 'Slack install state signature is invalid.',
            },
            400,
          )

        let signatureDifference = 0
        for (let i = 0; i < signature.length; i += 1)
          signatureDifference |= signature.charCodeAt(i) ^ expectedSignature.charCodeAt(i)
        if (signatureDifference !== 0)
          return c.json(
            {
              code: 'invalid_slack_install_state' as const,
              message: 'Slack install state signature is invalid.',
            },
            400,
          )

        const stateData = z.parse(
          z.object({ expiresAt: z.number(), redirectUri: z.string() }),
          JSON.parse(Base64.toString(payload)),
        )
        if (Date.now() > stateData.expiresAt)
          return c.json(
            {
              code: 'expired_slack_install_state' as const,
              message: 'Slack install state expired.',
            },
            400,
          )

        const redirectUri = `https://${c.env.HOST}/api/chat/slack/oauth/callback`
        if (stateData.redirectUri !== redirectUri)
          return c.json(
            {
              code: 'invalid_slack_install_state' as const,
              message: 'Slack install callback redirect URI does not match state.',
            },
            400,
          )

        await Chat.getChat().initialize()
        const result = await Chat.getSlack().handleOAuthCallback(c.req.raw, { redirectUri })
        const workspace = await c.var.db
          .selectFrom('workspace')
          .selectAll()
          .where('provider', '=', 'slack')
          .where('provider_id', '=', result.teamId)
          .executeTakeFirst()
        const now = new Date().toISOString()
        const previewReactionTipEmojis = getPreviewReactionTipEmojis(c.env.HOST)
        const workspaceId = workspace?.id ?? Nanoid.generate()
        if (workspace)
          await c.var.db
            .updateTable('workspace')
            .set({
              installed_at: now,
              name: result.installation.teamName ?? null,
              uninstalled_at: null,
              updated_at: now,
            })
            .where('id', '=', workspace.id)
            .execute()
        else {
          await c.var.db
            .insertInto('workspace')
            .values({
              created_at: now,
              default_amount: 1000,
              id: workspaceId,
              installed_at: now,
              name: result.installation.teamName ?? null,
              provider: 'slack',
              provider_id: result.teamId,
              uninstalled_at: null,
              updated_at: now,
            })
            .execute()
        }
        if (previewReactionTipEmojis) {
          // Preview Slack apps use PR-specific reaction emojis, so replace default fallback
          // behavior with preview-specific reaction tip configs.
          await c.var.db
            .deleteFrom('reaction_tip_config')
            .where('workspace_id', '=', workspaceId)
            .execute()
          await c.var.db
            .insertInto('reaction_tip_config')
            .values(
              Tip.defaultReactionTipConfigs.map((config, index) => ({
                amount: config.amount,
                created_at: now,
                emoji: previewReactionTipEmojis[index]!,
                id: Nanoid.generate(),
                updated_at: now,
                workspace_id: workspaceId,
              })),
            )
            .execute()
        }

        const url = new URL(c.req.url)
        return Response.redirect(
          `${url.origin}/?slack=installed&team=${encodeURIComponent(result.installation.teamName ?? result.teamId)}`,
          302,
        )
      } catch (error) {
        return c.json(
          {
            code: 'slack_oauth_failed' as const,
            message: error instanceof Error ? error.message : 'Request failed.',
          },
          400,
        )
      }
    },
  )
  .get('/api/health', async (c) => {
    await c.env.DB.prepare('SELECT 1').first()
    return c.json({ ok: true })
  })

async function linkAccount(
  c: Context<AppEnv>,
  body: {
    address: string
    /**
     * A claimed account, whose claim authorized the link's access key onchain: on the claimable
     * account's chain, for its token.
     */
    claimed?: { chainId: number; serialized: string; tokenAddress: string } | undefined
    disconnectExistingAccount?: boolean | undefined
    keyAuthorization: unknown
    token: string
  },
) {
  const link = await c.var.db
    .selectFrom('account_link_token')
    .innerJoin('member', 'member.id', 'account_link_token.member_id')
    .innerJoin('workspace', 'workspace.id', 'member.workspace_id')
    .select([
      'account_link_token.access_key_address',
      'account_link_token.access_key_ciphertext',
      'account_link_token.access_key_expires_at',
      'account_link_token.access_key_public_key',
      'account_link_token.expires_at',
      'account_link_token.id',
      'account_link_token.member_id',
      'account_link_token.pending_tip',
      'account_link_token.prompt_message_id',
      'account_link_token.prompt_thread_id',
      'account_link_token.provider_channel_id',
      'account_link_token.channel_provider_id',
      'account_link_token.used_at',
      'member.provider_identity_id as member_provider_identity_id',
      'member.provider_user_id as member_provider_user_id',
      'workspace.chain_id',
      'workspace.default_token_address',
      'workspace.id as workspace_id',
      'workspace.provider_id',
    ])
    .where('account_link_token.token_hash', '=', await AccountLink.hashToken(c.env, body.token))
    .executeTakeFirst()
  if (!link || link.used_at || Date.now() > new Date(link.expires_at).getTime())
    return c.json(
      {
        code: 'invalid_account_link' as const,
        message: 'This connection link is invalid or expired.',
        ok: false as const,
      },
      404,
    )

  try {
    const verified = body.claimed
      ? {
          expiresAt: link.access_key_expires_at,
          rootAddress: Address.checksum(body.address),
          serialized: body.claimed.serialized,
        }
      : await AccountLink.verifyKeyAuthorization({
          accessKeyAddress: link.access_key_address,
          chainId: link.chain_id,
          env: c.env,
          expiresAt: link.access_key_expires_at,
          keyAuthorization: body.keyAuthorization,
          rootAddress: body.address,
          tokenAddress: Address.checksum(
            link.default_token_address ?? Tempo.getDefaultTokenAddress(link.chain_id),
          ),
        })
    const now = new Date().toISOString()
    const existingAccount = await c.var.db
      .selectFrom('account')
      .selectAll()
      .where('address', '=', verified.rootAddress)
      .executeTakeFirst()
    const account = await (async () => {
      if (existingAccount) {
        await c.var.db
          .updateTable('account')
          .set({ updated_at: now })
          .where('id', '=', existingAccount.id)
          .execute()
        return existingAccount
      }

      const id = Nanoid.generate()
      await c.var.db
        .insertInto('account')
        .values({
          address: verified.rootAddress,
          created_at: now,
          id,
          updated_at: now,
        })
        .execute()
      return await c.var.db
        .selectFrom('account')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    })()

    const duplicate = await c.var.db
      .selectFrom('member')
      .innerJoin('provider_identity', 'provider_identity.id', 'member.provider_identity_id')
      .select(['member.id', 'member.provider_identity_id'])
      .where('member.workspace_id', '=', link.workspace_id)
      .where('member.id', '!=', link.member_id)
      .where('provider_identity.account_id', '=', account.id)
      .executeTakeFirst()
    if (duplicate && !body.disconnectExistingAccount)
      return c.json(
        {
          code: 'account_already_connected' as const,
          message: 'This wallet is already connected to another Slack account in this workspace.',
        },
        409,
      )
    if (duplicate && body.disconnectExistingAccount) {
      const duplicateIdentities = await c.var.db
        .selectFrom('member')
        .innerJoin('provider_identity', 'provider_identity.id', 'member.provider_identity_id')
        .select('member.provider_identity_id')
        .where('member.workspace_id', '=', link.workspace_id)
        .where('member.id', '!=', link.member_id)
        .where('provider_identity.account_id', '=', account.id)
        .execute()
      const duplicateIdentityIds = duplicateIdentities.map((row) => row.provider_identity_id)
      await c.var.db
        .updateTable('provider_identity')
        .set({ account_id: null, updated_at: now })
        .where('id', 'in', duplicateIdentityIds)
        .execute()
    }

    const accessKeyChainId = body.claimed?.chainId ?? link.chain_id
    const accessKeyTokenAddress = Address.checksum(
      body.claimed?.tokenAddress ??
        link.default_token_address ??
        Tempo.getDefaultTokenAddress(link.chain_id),
    )
    await c.var.db
      .deleteFrom('access_key')
      .where('account_id', '=', account.id)
      .where('chain_id', '=', accessKeyChainId)
      .where('token_address', '=', accessKeyTokenAddress)
      .execute()
    await c.var.db
      .deleteFrom('access_key')
      .where('account_id', '=', account.id)
      .where('chain_id', '=', accessKeyChainId)
      .where('token_address', 'is', null)
      .execute()
    await c.var.db
      .insertInto('access_key')
      .values({
        account_id: account.id,
        address: link.access_key_address,
        authorization: verified.serialized,
        // The claim authorized the key onchain, so tips never carry its key authorization.
        ...(body.claimed ? { authorization_used_at: now } : {}),
        chain_id: accessKeyChainId,
        ciphertext: link.access_key_ciphertext,
        created_at: now,
        expires_at: verified.expiresAt,
        id: Nanoid.generate(),
        revoked_at: null,
        token_address: accessKeyTokenAddress,
        updated_at: now,
      })
      .execute()
    if (link.member_provider_identity_id)
      await c.var.db
        .updateTable('provider_identity')
        .set({ account_id: account.id, updated_at: now })
        .where('id', '=', link.member_provider_identity_id)
        .execute()
    await c.var.db
      .updateTable('account_link_token')
      .set({
        access_key_authorization: verified.serialized,
        account_id: account.id,
        used_at: now,
      })
      .where('id', '=', link.id)
      .execute()
    // A member who connects another wallet instead of claiming gets their claimable accounts'
    // balances there. The cron forwards any that fail here.
    if (!body.claimed && link.member_provider_identity_id)
      c.executionCtx.waitUntil(
        (async () => {
          const claimables = await c.var.db
            .selectFrom('claimable_account')
            .select('id')
            .where('provider_identity_id', '=', link.member_provider_identity_id)
            .where('account_id', '!=', account.id)
            .where('claimed_at', 'is', null)
            .where('swept_at', 'is', null)
            // A wallet that is a claimed account is the member's only on the chain it was claimed
            // on, so accounts on other chains wait for their refund instead.
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom('claimable_account as claimed')
                    .select('claimed.id')
                    .where('claimed.account_id', '=', account.id)
                    .whereRef('claimed.chain_id', '!=', 'claimable_account.chain_id'),
                ),
              ),
            )
            .execute()
          for (const claimable of claimables)
            await Claim.sweep(c.env, c.var.db, {
              id: claimable.id,
              kind: 'forward',
              to: Address.checksum(account.address),
            })
        })().catch((error) => {
          console.error('Failed to forward claimable accounts after wallet connection:', error)
        }),
      )
    c.executionCtx.waitUntil(
      (async () => {
        const pendingTips = await c.var.db
          .selectFrom('pending_tip')
          .select('id')
          .where('recipient_member_id', '=', link.member_id)
          .where('status', '=', 'pending')
          .execute()
        for (const pendingTip of pendingTips)
          await c.env.PENDING_TIP_QUEUE.send({ pendingTipId: pendingTip.id })
      })().catch((error) => {
        console.error('Failed to enqueue pending tips after wallet connection:', error)
      }),
    )
    c.executionCtx.waitUntil(
      (async () => {
        const row = await c.var.db
          .selectFrom('account_link_token')
          .select('pending_tip')
          .where('id', '=', link.id)
          .executeTakeFirst()
        if (!row?.pending_tip) return
        // Clearing the column claims the tip, so a second connect of the link sends nothing, and the
        // tip's idempotency key keeps a retried send to one payment.
        const claimed = await c.var.db
          .updateTable('account_link_token')
          .set({ pending_tip: null })
          .where('id', '=', link.id)
          .where('pending_tip', '=', row.pending_tip)
          .executeTakeFirst()
        if (!claimed.numUpdatedRows) return
        const pending = JSON.parse(row.pending_tip) as Chat.PendingSlackTip
        await Chat.getChat().initialize()
        const installation = await Chat.getSlack().getInstallation(pending.providerId)
        if (!installation) return
        await Chat.getSlack().withBotToken(installation.botToken, () =>
          Chat.sendConnectedSlackTip(pending, {
            fullName: '',
            isBot: false,
            isMe: false,
            userId: link.member_provider_user_id,
            userName: '',
          }),
        )
      })().catch((error) => {
        console.error('Failed to send pending tip after wallet connection:', error)
      }),
    )

    if (link.provider_channel_id)
      c.executionCtx.waitUntil(
        (async () => {
          await Chat.getChat().initialize()
          const installation = await Chat.getSlack().getInstallation(
            link.channel_provider_id ?? link.provider_id,
          )
          if (!installation) return

          const reactionTipConfigs = await c.var.db
            .selectFrom('reaction_tip_config')
            .select(['amount', 'emoji'])
            .where('workspace_id', '=', link.workspace_id)
            .orderBy('amount', 'asc')
            .orderBy('emoji', 'asc')
            .execute()
          const reactionTipConfigsText = (
            reactionTipConfigs.length ? reactionTipConfigs : Tip.defaultReactionTipConfigs
          )
            .map(
              (config) =>
                `:${config.emoji}: \`:${config.emoji}:\` (${formatAmount(config.amount)})`,
            )
            .join(', ')

          const channelRef = Chat.getChat().channel(
            link.provider_channel_id!.startsWith('slack:')
              ? link.provider_channel_id!
              : `slack:${link.provider_channel_id!}`,
          )
          const truncatedAddress = `${account.address.slice(0, 6)}…${account.address.slice(-4)}`
          const explorerUrl = Tempo.explorerLink(link.chain_id, account.address)
          // The link's saved tip sends on its own, so the card says so rather than ask the sender to
          // run the command again, which would send a second payment.
          const pendingTip = link.pending_tip
            ? (JSON.parse(link.pending_tip) as Chat.PendingSlackTip)
            : null
          const pendingTipText = pendingTip
            ? `Sending your tip to ${
                pendingTip.usergroupId
                  ? Slack.formatUsergroupMention(pendingTip.usergroupId, pendingTip.usergroupLabel)
                  : Chat.formatProviderUserMentionSummary(
                      pendingTip.recipients.map((recipient) => recipient.recipientProviderUserId),
                    )
              }. Its receipt posts in the channel.`
            : null

          const message = {
            card: chat.Card({
              children: [
                chat.CardText(`Connected \`${truncatedAddress}\` <${explorerUrl}|View>`),
                ...(pendingTipText ? [chat.CardText(pendingTipText)] : []),
                chat.CardText(
                  `Mention \`@${getSlackBotDisplayName(c.env.HOST)} @user\` or use \`${getSlackCommand(c.env.HOST)} @user\` to send a payment. React with ${reactionTipConfigsText} to tip a message.`,
                  { style: 'muted' },
                ),
              ],
            }),
            fallbackText: pendingTipText
              ? `Connected\nWallet: ${account.address}\n${pendingTipText}`
              : `Connected\nWallet: ${account.address}\nUse ${getSlackCommand(c.env.HOST)} @user to send your first tip.`,
          }
          await Chat.getSlack().withBotToken(installation.botToken, async () => {
            // Replaces the connect prompt in place. Its response_url lasts 30 minutes from the
            // click, so without one, or once it expires, the Connected card posts as a new message.
            const replaced =
              link.prompt_message_id && link.prompt_thread_id
                ? await Chat.getSlack()
                    .editMessage(link.prompt_thread_id, link.prompt_message_id, message)
                    .then(() => true)
                    .catch(() => false)
                : false
            if (!replaced)
              await channelRef.postEphemeral(link.member_provider_user_id, message, {
                fallbackToDM: false,
              })
          })
        })().catch((error) => {
          console.error('Failed to notify Slack member after wallet connection:', error)
        }),
      )

    return c.json({ ok: true as const })
  } catch (error) {
    return c.json(
      {
        code: 'invalid_key_authorization' as const,
        message: error instanceof Error ? error.message : 'Invalid key authorization.',
      },
      400,
    )
  }
}

async function confirmPayment(
  c: Context<AppEnv>,
  body: {
    accessKey?: { address: string; privateKey: `0x${string}` } | undefined
    address: string
    keyAuthorization: unknown
    token: string
  },
) {
  try {
    const data = await Tip.getConfirmationData(c.env, body.token)
    const result = await Tip.confirmTipRequest(c.env, {
      accessKey: body.accessKey,
      address: body.address,
      keyAuthorization: body.keyAuthorization,
      token: body.token,
    })
    if (!result.ok)
      return c.json(
        {
          code: result.code,
          message: result.code === 'failed' ? 'Payment failed. Try again.' : result.message,
          ok: false as const,
        },
        400,
      )

    if (result.status === 'sent' && data.payload.providerId === Twitter.twitterProviderId)
      c.executionCtx.waitUntil(
        Twitter.postConfirmationReceipt(c.env, {
          providerChannelId: data.payload.providerChannelId,
          providerThreadId: data.payload.providerThreadId,
          result,
        }).catch((error) => {
          console.error('Failed to post Twitter receipt after confirmation:', error)
        }),
      )
    else if (
      result.status === 'sent' &&
      Chat.isReactionTipIdempotencyKey(data.payload.idempotencyKey)
    )
      c.executionCtx.waitUntil(
        (async () => {
          await Chat.getChat().initialize()
          const db = DB.create(c.env.DB)
          const reactionTip = await db
            .selectFrom('reaction_tip')
            .innerJoin('workspace', 'workspace.id', 'reaction_tip.workspace_id')
            .innerJoin('tip', 'tip.idempotency_key', 'reaction_tip.idempotency_key')
            .select([
              'reaction_tip.channel_id',
              'reaction_tip.id',
              'reaction_tip.reaction',
              'reaction_tip.thread_ts',
              'reaction_tip.workspace_id',
              'tip.id as tip_id',
            ])
            .where('reaction_tip.workspace_id', '=', data.payload.workspaceId)
            .where('reaction_tip.idempotency_key', '=', data.payload.idempotencyKey)
            .where('tip.confirmed_at', 'is not', null)
            .executeTakeFirst()
          if (!reactionTip) return

          await db
            .updateTable('reaction_tip')
            .set({ tip_id: reactionTip.tip_id, updated_at: new Date().toISOString() })
            .where('id', '=', reactionTip.id)
            .where('tip_id', 'is', null)
            .execute()
          await Chat.updateReactionTipAggregate(data.payload.providerId, {
            channelId: reactionTip.channel_id,
            threadTs: reactionTip.thread_ts,
            workspaceId: reactionTip.workspace_id,
          })
        })().catch((error) => {
          console.error('Failed to update Slack reaction tip aggregate after confirmation:', error)
        }),
      )
    else if (
      result.status === 'sent' &&
      Chat.isReceiptBoostIdempotencyKey(data.payload.idempotencyKey)
    )
      c.executionCtx.waitUntil(
        (async () => {
          await Chat.getChat().initialize()
          const installation = await Chat.getSlack().getInstallation(data.payload.providerId)
          if (!installation) return

          const [, workspaceId, channelId, messageTs] = data.payload.idempotencyKey.split(':')
          if (!workspaceId || !channelId || !messageTs) return
          const receipt = await c.var.db
            .selectFrom('tip_receipt_message')
            .select(['message_ts', 'thread_ts'])
            .where('workspace_id', '=', workspaceId)
            .where('channel_id', '=', channelId)
            .where('message_ts', '=', messageTs)
            .executeTakeFirst()
          if (!receipt) return

          const listedMessageTs = await Chat.updateReceiptBoosts(data.payload.providerId, {
            channelId,
            threadTs: receipt.thread_ts,
            workspaceId,
          })
          if (
            receipt.thread_ts !== receipt.message_ts ||
            listedMessageTs.includes(receipt.message_ts)
          ) {
            if (data.payload.skippedRecipients?.length) {
              const skippedBody = new URLSearchParams()
              const recipientCount = data.payload.recipients?.length ?? 1
              const skippedCount = data.payload.skippedRecipients.length
              skippedBody.set('channel', channelId)
              skippedBody.set(
                'text',
                `Boost sent to ${recipientCount} ${recipientCount === 1 ? 'account' : 'accounts'}. Skipped ${skippedCount} ${skippedCount === 1 ? 'account' : 'accounts'} that can no longer receive payments.`,
              )
              skippedBody.set('thread_ts', receipt.thread_ts)
              skippedBody.set('user', data.payload.senderProviderUserId)
              await Chat.getSlack().withBotToken(installation.botToken, () =>
                fetch(`${c.env.SLACK_API_URL}/chat.postEphemeral`, {
                  body: skippedBody,
                  headers: { authorization: `Bearer ${installation.botToken}` },
                  method: 'POST',
                }),
              )
            }
            return
          }

          const originalReceiptLink = (() => {
            if (receipt.thread_ts === receipt.message_ts) return ''
            const url = new URL('slack://channel')
            url.searchParams.set('team', data.payload.providerId)
            url.searchParams.set('id', channelId)
            url.searchParams.set('message', receipt.message_ts)
            return ` <${url}|this message>`
          })()
          const receiptLink = `<${Tempo.formatTxLink(result.chainId, result.transactionHash)}|Receipt>`
          const text = `<@${result.senderProviderUserId}> boosted${originalReceiptLink} · ${receiptLink}`
          const body = new URLSearchParams()
          body.set(
            'blocks',
            JSON.stringify([
              {
                text: { text, type: 'mrkdwn' },
                type: 'section',
              },
            ]),
          )
          body.set('channel', channelId)
          body.set('text', text.replace(receiptLink, 'Receipt'))
          body.set('thread_ts', receipt.thread_ts)
          body.set('unfurl_links', 'false')
          body.set('unfurl_media', 'false')
          const response = await Chat.getSlack().withBotToken(installation.botToken, () =>
            fetch(`${c.env.SLACK_API_URL}/chat.postMessage`, {
              body,
              headers: { authorization: `Bearer ${installation.botToken}` },
              method: 'POST',
            }),
          )
          const json = z.parse(
            z.object({
              error: z.string().optional(),
              ok: z.boolean().optional(),
              ts: z.string().optional(),
            }),
            await response.json(),
          )
          if (!json.ok || !json.ts)
            throw new Error(json.error ?? 'Slack API chat.postMessage failed.')
          await Chat.recordSlackReceiptMessageForTransaction(c.var.db, {
            channelId,
            messageTs: json.ts,
            threadTs: receipt.thread_ts,
            transactionHash: result.transactionHash,
          })
          if (data.payload.skippedRecipients?.length) {
            const skippedBody = new URLSearchParams()
            const recipientCount = data.payload.recipients?.length ?? 1
            const skippedCount = data.payload.skippedRecipients.length
            skippedBody.set('channel', channelId)
            skippedBody.set(
              'text',
              `Boost sent to ${recipientCount} ${recipientCount === 1 ? 'account' : 'accounts'}. Skipped ${skippedCount} ${skippedCount === 1 ? 'account' : 'accounts'} that can no longer receive payments.`,
            )
            skippedBody.set('thread_ts', receipt.thread_ts)
            skippedBody.set('user', data.payload.senderProviderUserId)
            await Chat.getSlack().withBotToken(installation.botToken, () =>
              fetch(`${c.env.SLACK_API_URL}/chat.postEphemeral`, {
                body: skippedBody,
                headers: { authorization: `Bearer ${installation.botToken}` },
                method: 'POST',
              }),
            )
          }
        })().catch((error) => {
          console.error('Failed to post Slack boost receipt after confirmation:', error)
        }),
      )
    else if (result.status === 'sent' && Chat.isTipAskIdempotencyKey(data.payload.idempotencyKey))
      c.executionCtx.waitUntil(
        (async () => {
          const tipAskId = Chat.getTipAskIdFromIdempotencyKey(data.payload.idempotencyKey)
          if (!tipAskId) return
          await Chat.updateTipAskMessage(data.payload.providerId, { tipAskId })
        })().catch((error) => {
          console.error('Failed to update Slack tip jar after confirmation:', error)
        }),
      )
    else if (result.status === 'sent')
      c.executionCtx.waitUntil(
        (async () => {
          await Chat.getChat().initialize()
          const installation = await Chat.getSlack().getInstallation(data.payload.providerId)
          if (!installation) return

          const amount = Slack.formatTokenAmount(
            {
              amount: result.amount,
              currency: result.tokenCurrency,
              isDefaultToken: result.isDefaultToken,
              symbol: result.tokenSymbol,
            },
            await Chat.getTokenEmojiNames(installation.botToken),
          )
          const text =
            'recipients' in result
              ? `<@${result.senderProviderUserId}> ${result.memo ? 'sent' : 'tipped'} ${data.payload.groupId ? `<!subteam^${data.payload.groupId}${data.payload.groupLabel ? `|@${data.payload.groupLabel}` : ''}> ` : ''}${Chat.formatProviderUserMentionSummary(result.recipients.map((recipient) => recipient.recipientProviderUserId))} ${amount} each${result.memo ? ` for ${result.memo}` : ''}.\n${[
                  ...result.recipients.map(
                    (recipient) => `• <@${recipient.recipientProviderUserId}>`,
                  ),
                  ...(data.payload.skippedRecipients ?? [])
                    .slice(0, 10)
                    .map(
                      (recipient) =>
                        `• <@${recipient.recipientProviderUserId}> (${recipient.reason === 'you' ? 'you' : 'not connected yet'})`,
                    ),
                  ...((data.payload.skippedRecipients?.length ?? 0) > 10
                    ? [
                        `…and ${(data.payload.skippedRecipients?.length ?? 0) - 10} more not connected yet`,
                      ]
                    : []),
                ].join('\n')}`
              : `<@${result.senderProviderUserId}> ${result.memo ? 'sent' : 'tipped'} <@${result.recipientProviderUserId}> ${amount}${result.memo ? ` for ${result.memo}` : ''}.`
          const receiptText = text.replace(/\.$/, '')
          const receiptLink = `<${Tempo.formatTxLink(result.chainId, result.transactionHash)}|Receipt>`
          const receiptMessage = (() => {
            const lineBreakIndex = receiptText.indexOf('\n')
            if (lineBreakIndex === -1) return `${receiptText} · ${receiptLink}`
            return `${receiptText.slice(0, lineBreakIndex).replace(/\.$/, '')} · ${receiptLink}${receiptText.slice(lineBreakIndex)}`
          })()
          const threadId = data.payload.providerThreadId
          const feeNote =
            result.feePayer === 'sender'
              ? 'Fee sponsor unavailable; fee paid from your balance.'
              : undefined
          const body = new URLSearchParams()
          body.set(
            'blocks',
            JSON.stringify([
              {
                text: {
                  text: receiptMessage,
                  type: 'mrkdwn',
                },
                type: 'section',
              },
              ...(feeNote
                ? [{ elements: [{ text: feeNote, type: 'mrkdwn' }], type: 'context' }]
                : []),
            ]),
          )
          body.set('channel', data.payload.providerChannelId.replace(/^slack:/, ''))
          body.set(
            'text',
            `${receiptMessage.replace(receiptLink, 'Receipt')}${feeNote ? ` ${feeNote}` : ''}`,
          )
          if (threadId) body.set('thread_ts', threadId)
          body.set('unfurl_links', 'false')
          body.set('unfurl_media', 'false')
          try {
            const response = await Chat.getSlack().withBotToken(installation.botToken, () =>
              Chat.fetchWithTokenIcons(`${c.env.SLACK_API_URL}/chat.postMessage`, {
                body,
                headers: { authorization: `Bearer ${installation.botToken}` },
                method: 'POST',
              }),
            )
            const json = z.parse(
              z.object({
                error: z.string().optional(),
                ok: z.boolean().optional(),
                ts: z.string().optional(),
              }),
              await response.json(),
            )
            if (!json.ok) throw new Error(json.error ?? 'Slack API chat.postMessage failed.')
            if (json.ts)
              await Chat.recordSlackReceiptMessageForTransaction(c.var.db, {
                channelId: data.payload.providerChannelId.replace(/^slack:/, ''),
                messageTs: json.ts,
                threadTs: threadId ?? json.ts,
                transactionHash: result.transactionHash,
              })
          } finally {
            if (threadId) {
              const statusBody = new URLSearchParams()
              statusBody.set('channel_id', data.payload.providerChannelId.replace(/^slack:/, ''))
              statusBody.set('thread_ts', threadId)
              statusBody.set('status', '')
              await fetch(`${c.env.SLACK_API_URL}/assistant.threads.setStatus`, {
                body: statusBody,
                headers: { authorization: `Bearer ${installation.botToken}` },
                method: 'POST',
              }).catch(() => {
                // Best effort only. Confirmed payment flow must not depend on Slack assistant UI cleanup.
              })
            }
          }
        })().catch((error) => {
          console.error('Failed to post Slack receipt after confirmation:', error)
        }),
      )
    if (!('transactionHash' in result)) throw new Error('Payment failed.')
    return c.json({ ok: true as const, transactionHash: result.transactionHash })
  } catch (error) {
    return c.json(
      {
        code: 'confirmation_failed' as const,
        message: error instanceof Error ? error.message : 'Payment failed.',
        ok: false as const,
      },
      400,
    )
  }
}

function getTwitterPermissions(challenge: {
  accessKeyExpiry: string
  chainId: number
  tokenAddress: string
}) {
  return TempoId.permissions({
    chainId: challenge.chainId,
    expiresAt: challenge.accessKeyExpiry,
    limit: BigInt(AccountLink.reusableAccessKeyLimit),
    periodSeconds: AccountLink.reusableAccessKeyPeriodSeconds,
    tokenAddress: challenge.tokenAddress,
  })
}

/**
 * Returns the permissions of a link's access key on a chain, which a claim authorizes too: the
 * workspace's token on its own chain, and the chain's default token on another.
 */
function getLinkPermissions(
  link: { access_key_expires_at: string; chain_id: number; default_token_address: string | null },
  chainId: number,
) {
  return TempoId.permissions({
    chainId,
    expiresAt: link.access_key_expires_at,
    limit: BigInt(AccountLink.reusableAccessKeyLimit),
    periodSeconds: AccountLink.reusableAccessKeyPeriodSeconds,
    tokenAddress:
      (chainId === link.chain_id ? link.default_token_address : null) ??
      Tempo.getDefaultTokenAddress(chainId),
  })
}

/**
 * Returns the open claimable account that a connect link claims for its identity: the one on the
 * link's chain first, then the oldest on any other.
 */
async function getUnclaimedAccount(
  db: DB.Type,
  input: { chainId: number; providerIdentityId: string },
) {
  // Only the link's chain: the member's passkey controls the claimed account on that chain alone.
  return await db
    .selectFrom('claimable_account')
    .innerJoin('account', 'account.id', 'claimable_account.account_id')
    .selectAll('claimable_account')
    .select('account.address as account_address')
    .where('claimable_account.provider_identity_id', '=', input.providerIdentityId)
    .where('claimable_account.chain_id', '=', input.chainId)
    .where('claimable_account.claimed_at', 'is', null)
    // A sweep that started retires the account, even before its transaction lands.
    .where('claimable_account.sweep_started_at', 'is', null)
    .where('claimable_account.swept_at', 'is', null)
    .executeTakeFirst()
}

/**
 * Connects a claimed account through its link: the claim's key, which the claim authorized onchain
 * until `expiresAt`, becomes the link's access key, and the account its wallet.
 */
async function finishClaim(
  c: Context<AppEnv>,
  input: {
    claimable: {
      account_address: string
      chain_id: number
      id: string
      key_address: string
      key_ciphertext: string
    }
    expiresAt: string
    link: { chain_id: number; default_token_address: string | null; id: string }
    token: string
  },
) {
  const privateKey = await AccessKey.decrypt(c.env, input.claimable.key_ciphertext)
  const permissions = getLinkPermissions(
    { ...input.link, access_key_expires_at: input.expiresAt },
    input.claimable.chain_id,
  )
  await c.var.db
    .updateTable('account_link_token')
    .set({
      access_key_address: input.claimable.key_address,
      access_key_ciphertext: input.claimable.key_ciphertext,
      access_key_expires_at: input.expiresAt,
      access_key_public_key: PublicKey.toHex(Secp256k1.getPublicKey({ privateKey })),
    })
    .where('id', '=', input.link.id)
    .execute()
  const response = await linkAccount(c, {
    address: input.claimable.account_address,
    claimed: {
      chainId: input.claimable.chain_id,
      serialized: JSON.stringify(
        Claim.getKeyAuthorization({
          account: Address.checksum(input.claimable.account_address),
          permissions,
          privateKey,
        }),
      ),
      tokenAddress: permissions.limits[0]!.token,
    },
    keyAuthorization: undefined,
    token: input.token,
  })
  if (!response.ok) return response
  await c.var.db
    .updateTable('claimable_account')
    .set({ claimed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .where('id', '=', input.claimable.id)
    .execute()
  return c.json({ ok: true as const, status: 'connected' as const })
}

/** Returns the page URL that shows a link or confirmation response: its status, error, and hash. */
async function getResultUrl(path: string, response: Response) {
  const url = new URL(path, 'http://tip.bot')
  const json = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string; message?: string; transactionHash?: string }
  if (response.ok) {
    url.searchParams.set('status', json.transactionHash ? 'sent' : 'connected')
    if (json.transactionHash) url.searchParams.set('tx', json.transactionHash)
  } else if (json.code === 'account_already_connected') url.searchParams.set('status', 'conflict')
  else url.searchParams.set('error', json.message ?? 'Something went wrong. Try again.')
  return url.pathname + url.search
}
